import { serve } from "@emulators/core"
import { createHmac } from "node:crypto"
import { once } from "node:events"
import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

it(
	"binds a signed shared conversation and replies once through Vault",
	{
		tags: ["acceptance"],
		timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 180_000,
	},
	async ({ signal }) => {
		const token = "fixture-shared-reply-credential"
		const secret = "fixture-shared-channel-signing-secret"
		const organization = "RepoKey=="
		const thread = "ThreadKey="
		const author = "ReplyKey=="
		let actor = author
		const checks: Array<string> = []
		const replies: Array<unknown> = []
		const vendor = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				if (
					request.headers.get("x-fixture-provider-url") !== "https://api.github.com/graphql" ||
					request.headers.get("authorization") !== `Bearer ${token}`
				) {
					return new Response(null, { status: 401 })
				}
				const body = (await request.json()) as {
					query: string
					variables: { subject?: string; input?: unknown }
				}
				if (body.query.startsWith("query")) {
					checks.push(body.variables.subject ?? "")
					return Response.json({
						data: { viewer: { id: actor }, node: { id: thread, repository: { id: organization } } },
					})
				}
				if (!body.query.includes("addComment")) {
					return new Response(null, { status: 400 })
				}
				replies.push(body.variables.input)
				return Response.json({
					data: { addComment: { commentEdge: { node: { id: "ReplyReceipt" } } } },
				})
			},
		})
		if (!vendor.listening) {
			await once(vendor, "listening")
		}
		const endpoint = vendor.address()
		assert.ok(endpoint && typeof endpoint !== "string")
		const model = await startFakeOpenAIResponsesServer(() => ({
			kind: "reply",
			text: "Reply to the checked conversation",
		}))
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${endpoint.port}`,
				oauthProviderOrigin: "https://api.github.com",
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/CatalogPollingFixture.stack.ts",
					stack: "CatalogPollingFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const { baseUrl } = worker
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", { name: "Conversation fixture", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Conversation fixture" }),
				api.createResource("/v1/vaults", { display_name: "Shared replies" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token,
					scope: { match: "exact", targets: ["https://api.github.com/graphql"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const create = (identity_id: string) =>
				api.apiJson<{ readonly id: string; readonly path: string }>("/v1/inbound_channels", {
					method: "POST",
					signal,
					body: {
						type: "github",
						identity_id,
						space: thread,
						agent_id: agent.id,
						environment_id: environment.id,
						signing_secret: secret,
						credential: { vault_id: vault.id, credential_id: credential.id },
					},
				})
			expect((await create("ForeignRepo")).status).toBe(400)
			const created = await create(organization)
			expect(created.status, JSON.stringify(created.body)).toBe(201)
			expect(created.body).toMatchObject({
				identity_id: organization,
				bot_user_id: author,
				space: thread,
			})
			const send = (
				id: string,
				{ space = thread, repo = organization, sender = "HumanAuthor" } = {},
			) => {
				const body = JSON.stringify({
					action: "created",
					repository: { id: 123, node_id: repo },
					issue: { node_id: space },
					comment: { node_id: id, body: "Fixture human comment" },
					sender: { node_id: sender, type: "User" },
				})
				const hash = createHmac("sha256", secret).update(body).digest("hex")
				return fetch(baseUrl + created.body.path, {
					method: "POST",
					headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${hash}` },
					body,
					signal,
				})
			}
			for (const message of [
				{ space: "ForeignThread" },
				{ repo: "ForeignRepo" },
				{ sender: author },
			]) {
				expect(await (await send("IgnoreComment", message)).json()).toEqual({ status: "ignored" })
			}
			expect(await (await send("HumanComment")).json()).toEqual({ status: "accepted" })
			expect(await (await send("HumanComment")).json()).toEqual({ status: "accepted" })
			await expect
				.poll(() => replies, { timeout: 45_000 })
				.toEqual([{ subjectId: thread, body: "Reply to the checked conversation" }])
			expect(model.requests.map(({ lastUserText }) => lastUserText)).toEqual([
				"Fixture human comment",
			])
			expect(checks).toEqual([thread, thread, thread])
			actor = "ChangedReplyActor"
			expect(await (await send("SecondComment")).json()).toEqual({ status: "accepted" })
			await expect.poll(() => checks.length, { timeout: 45_000 }).toBe(4)
			expect(replies).toHaveLength(1)
			expect(
				(
					await api.apiFetch(`/v1/inbound_channels/${created.body.id}`, {
						method: "DELETE",
						signal,
					})
				).status,
			).toBe(200)
			expect((await send("RevokedComment")).status).toBe(404)
		} finally {
			await worker?.stop()
			await model.close()
			await new Promise<void>((done) => {
				vendor.close(() => done())
				vendor.closeAllConnections()
			})
		}
	},
)
