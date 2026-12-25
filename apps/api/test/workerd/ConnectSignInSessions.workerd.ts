import ringcentral from "@checkfu/integrations/services/ringcentral"
import { fakeService } from "@checkfu/integrations/testing"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { connect, recorded, startConnectSignIn } from "./ConnectSignInVendor.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_API_KEY, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const CLIENT = { clientId: "workerd-client", clientSecret: "client-SECRET-workerd-7c1e" }
const ORIGIN = "https://platform.ringcentral.com"
const TOKEN_URL = `${ORIGIN}/restapi/oauth/token`
const NUMBER_URL = `${ORIGIN}/restapi/v1.0/account/~/extension/~/phone-number`
const ACTION = "list_one_extension_phone_number"
const LIFETIME = 4

it(
	"gives each end user's session the account they connected, from the vault alone and across a refresh",
	{ tags: ["acceptance"], timeout: 720_000 },
	async ({ signal }) => {
		const vendor = fakeService(ringcentral, { credentials: {}, oauth: { ringex_oauth: CLIENT } })
		const { seen, issued, answer } = recorded(vendor, TOKEN_URL, LIFETIME)
		const model = await startFakeOpenAIResponsesServer((request) => {
			switch (request.toolOutputs.length) {
				case 0:
					return { kind: "tool_call", name: "tool_search", arguments: { query: ACTION } }
				case 1:
					return {
						kind: "tool_call",
						name: `mcp__ringcentral__${ACTION}`,
						arguments: { query: { page: "1", perPage: "1" } },
					}
				default:
					return { kind: "reply", text: "The number is on file." }
			}
		})
		const stack = await startConnectSignIn(
			ORIGIN,
			(request) => {
				if (!request.url.startsWith(NUMBER_URL)) {
					return answer(request)
				}
				seen.push({
					url: request.url,
					authorization: request.headers.get("authorization"),
					form: {},
				})
				return Promise.resolve(Response.json({ records: [] }))
			},
			signal,
			{ modelUrl: model.baseUrl },
		).catch(async (error: unknown) => {
			await model.close()
			throw error
		})
		let text = ""
		try {
			const client = new Checkfu({ baseURL: stack.baseUrl, apiKey: TEST_API_KEY })
			const { listAllEvents } = piSessionHelpers({
				baseUrl: () => stack.baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const registered = await client.oauthClients.create({
				service: "ringcentral",
				client_id: CLIENT.clientId,
				client_secret: CLIENT.clientSecret,
			})

			// Every token belongs to the end user whose sign-in or refresh it came from.
			const owners = new Map<string, string>()
			const grants = () => seen.filter(({ url }) => url === TOKEN_URL)
			const own = (user: string) => {
				for (const [index, grant] of grants().entries()) {
					const tokens = issued[index]
					const owner = owners.get(grant.form["refresh_token"] ?? "") ?? user
					if (tokens !== undefined && !owners.has(tokens.access_token)) {
						owners.set(tokens.access_token, owner)
						owners.set(tokens.refresh_token, owner)
					}
				}
			}
			const users: Array<{ readonly name: string; readonly vault: string }> = []
			for (const name of ["first", "second"]) {
				const vault = await client.vaults.create({ display_name: `End user ${name}` })
				const { credentials } = await connect(
					stack,
					vendor,
					"ringcentral",
					ORIGIN,
					vault.id,
					registered.redirect_uri,
					"ringex_oauth",
				)
				expect(credentials.map(({ auth }) => auth.type)).toEqual(["api_oauth"])
				own(name)
				users.push({ name, vault: vault.id })
			}
			expect(grants()).toHaveLength(2)

			const toolset = await client.catalogEntries.openapiDocument.retrieve("ringcentral", {
				action: ACTION,
			})
			const [agent, environment] = await Promise.all([
				client.agents.create({
					name: "Phone number reader",
					model: TEST_MODEL,
					tools: [toolset],
				}),
				client.environments.create({ name: "End user workspace" }),
			])

			const calls = () => seen.filter(({ url }) => url.startsWith(NUMBER_URL))
			const settled = async (sessionId: string, results: number) => {
				await expect
					.poll(
						async () =>
							(await listAllEvents(sessionId)).filter(
								(event) =>
									event.type === "session.status_idle" && event.stop_reason?.type === "end_turn",
							).length,
						{ timeout: 120_000 },
					)
					.toBe(results)
				const events = await listAllEvents(sessionId)
				expect(
					events.filter(({ type }) => type === "agent.mcp_tool_result"),
					JSON.stringify(events),
				).toMatchObject(Array.from({ length: results }, () => ({ is_error: false })))
				return JSON.stringify(events)
			}
			// The owner of the token the latest API call carried, which must be the newest one issued.
			const caller = () => {
				own("nobody")
				const bearer =
					calls()
						.at(-1)
						?.authorization?.replace(/^Bearer /u, "") ?? ""
				return { bearer, owner: owners.get(bearer) }
			}

			const sessions: Array<string> = []
			const bearers: Array<string> = []
			for (const [index, user] of users.entries()) {
				const session = await client.sessions.create({
					agent: agent.id,
					environment_id: environment.id,
					vault_ids: [user.vault],
					initial_events: [userMessage("Read my phone number.")],
				})
				expect(session.mcp_server_credentials).toMatchObject([
					{ mcp_server_name: toolset.name, vault_id: user.vault },
				])
				text += await settled(session.id, 1)
				expect(calls()).toHaveLength(index + 1)
				const { bearer, owner } = caller()
				expect(owner).toBe(user.name)
				sessions.push(session.id)
				bearers.push(bearer)
			}
			expect(new Set(bearers).size).toBe(2)

			await new Promise<void>((settle) => {
				setTimeout(settle, LIFETIME * 1000 + 200)
			})
			const before = grants().length
			await client.sessions.events.send(sessions[0] ?? "", {
				events: [userMessage("Read it again.")],
			})
			text += await settled(sessions[0] ?? "", 2)
			expect(calls()).toHaveLength(3)
			const refreshes = grants().slice(before)
			expect(refreshes.map(({ form }) => form["grant_type"])).toEqual(["refresh_token"])
			expect(owners.get(refreshes[0]?.form["refresh_token"] ?? "")).toBe("first")
			const again = caller()
			expect(again.owner).toBe("first")
			expect(again.bearer).toBe(issued.at(-1)?.access_token)
			expect(bearers).not.toContain(again.bearer)
		} finally {
			text += await stack.stop()
			await model.close()
		}
		expect(issued.length).toBeGreaterThan(2)
		for (const tokens of issued) {
			expect(text).not.toContain(tokens.access_token)
			expect(text).not.toContain(tokens.refresh_token)
		}
		expect(text).not.toContain(CLIENT.clientSecret)
	},
)
