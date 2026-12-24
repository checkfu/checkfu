import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer, serve } from "@emulators/core"
import { linearPlugin, seedFromConfig } from "@emulators/linear"
import type { JsonObject } from "effect/Schema"
import { parseResponseJson } from "./WorkerdStack.ts"

type Server = ReturnType<typeof serve>
type Delivery = { readonly body: ArrayBuffer; readonly headers: Headers }
type GraphQLResult<Data> = {
	readonly data?: Data
	readonly errors?: ReadonlyArray<{ readonly message: string }>
}
type Issue = { readonly id: string; readonly title: string }

const loopbackUrl = async (server: Server) => {
	if (!server.listening) {
		await once(server, "listening")
	}
	const address = server.address()
	assert.ok(address !== null && typeof address !== "string", "Expected a loopback port.")
	return `http://127.0.0.1:${address.port}`
}

const closeServer = (server: Server) =>
	new Promise<void>((resolve) => {
		server.close(() => resolve())
		server.closeAllConnections()
	})

export async function startLinearEmulator(signingSecret: string) {
	const readToken = randomBytes(32).toString("base64url")
	const writeToken = randomBytes(32).toString("base64url")
	const emulator = createServer(linearPlugin)
	const deliveries: Array<Delivery> = []
	const answers: Array<Promise<Response>> = []
	let receive: ((delivery: Delivery) => Promise<Response>) | undefined
	const relay = serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const delivery = { body: await request.arrayBuffer(), headers: new Headers(request.headers) }
			deliveries.push(delivery)
			assert.ok(receive, "Point the webhook relay at the test endpoint before sending a delivery.")
			const answer = receive(delivery)
			answers.push(answer)
			return answer
		},
	})
	const server = serve({ hostname: "127.0.0.1", port: 0, fetch: emulator.app.fetch })
	const close = async () => {
		await Promise.all([closeServer(relay), closeServer(server)])
	}
	try {
		const relayUrl = await loopbackUrl(relay)
		const baseUrl = await loopbackUrl(server)
		const email = "fixture@example.test"
		seedFromConfig(emulator.store, baseUrl, {
			organization: { name: "Release fixture" },
			users: [{ email, name: "Issue owner" }],
			teams: [{ key: "REL", name: "Release" }],
			strict_scopes: true,
			tokens: [
				{ token: readToken, user: email, scopes: ["read"] },
				{ token: writeToken, user: email, scopes: ["read", "issues:create"] },
			],
			webhooks: [
				{
					url: relayUrl + "/events",
					resource_types: ["Issue"],
					team: "REL",
					secret: signingSecret,
				},
			],
		})
		const query = async <Data>(token: string, query: string, variables?: JsonObject) => {
			const response = await fetch(baseUrl + "/graphql", {
				method: "POST",
				headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
				body: JSON.stringify({ query, variables }),
			})
			const body = await response.text()
			assert.ok(
				response.status === 200 || response.status === 400,
				`Unexpected GraphQL status ${response.status}: ${body}`,
			)
			return parseResponseJson<GraphQLResult<Data>>("POST", "/graphql", response.status, body)
		}
		const project = await query<{
			readonly organization: { readonly id: string }
			readonly teams: { readonly nodes: ReadonlyArray<{ readonly id: string }> }
		}>(readToken, "{ organization { id } teams { nodes { id } } }")
		const organizationId = project.data?.organization.id
		const teamId = project.data?.teams.nodes[0]?.id
		assert.ok(organizationId && teamId, "Expected the seeded organization and team.")
		const createIssue = (token: string, title: string, description: string) =>
			query<{ readonly issueCreate: { readonly success: boolean; readonly issue: Issue } }>(
				token,
				"mutation($team: String!, $title: String!, $description: String!) { issueCreate(input:{teamId:$team,title:$title,description:$description}) { success issue { id title } } }",
				{ team: teamId, title, description },
			)

		return {
			organizationId,
			deliveries,
			/** Linear gives up on a delivery after 10 s and hides why it failed; this waits and throws. */
			answered: () => Promise.all(answers),
			forwardDeliveries: (handler: (delivery: Delivery) => Promise<Response>) => {
				receive = handler
			},
			tryReadOnlyWrite: (title: string, description: string) =>
				createIssue(readToken, title, description),
			openIssue: async (title: string, description: string) => {
				const result = await createIssue(writeToken, title, description)
				const issue = result.data?.issueCreate
				assert.ok(issue?.success, "Expected the writable credential to open the issue.")
				return issue.issue
			},
			readIssue: async (id: string) =>
				(
					await query<{ readonly issue: Issue | null }>(
						readToken,
						"query($id: String!) { issue(id:$id) { id title } }",
						{ id },
					)
				).data?.issue,
			close,
		}
	} catch (error) {
		await close()
		throw error
	}
}
