import { serve } from "@emulators/core"
import teams from "@checkfu/integrations/services/microsoft-teams"
import {
	channelSigningKeys,
	fakeService,
	signedChannelDelivery,
} from "@checkfu/integrations/testing"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { once } from "node:events"
import { expect, it } from "vitest"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS, piSessionHelpers } from "./PiSessionStack.ts"
import { AUTH_HEADERS, startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

interface Conversation {
	readonly type: string
	readonly id: string
	readonly channel_id: string
	readonly kind: string
	readonly session_id: string
}

/** Follows a message's file link, which is under the deployment's public origin, on the local Worker. */
const linked = async (baseUrl: string, text: string | undefined) => {
	const link = new URL(text?.split(": ").at(-1) ?? "")
	expect(link.origin).toBe("https://inbound-registration.example.com")
	const response = await fetch(baseUrl + link.pathname + link.search)
	return [response.status, await response.text()]
}

it(
	"sends to a stored Teams conversation from the API and the agent, and refuses every other target",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 240_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const appId = "8e0b8d4a-1111-4222-8333-444455556666"
		const password = "fixture-teams-bot-password"
		const tenant = "2432b57b-0abd-43db-aa7b-16eadd115d34"
		const tokenOrigin = "https://login.microsoftonline.com"
		const tokenUrl = `${tokenOrigin}/${tenant}/oauth2/v2.0/token`
		const keysUrl = "https://login.botframework.com/v1/.well-known/keys"
		const serviceUrl = "https://smba.trafficmanager.net/amer"
		const conversation = "a:1workerd-proactive-conversation"
		const activities = `${serviceUrl}/v3/conversations/${encodeURIComponent(conversation)}/activities`
		const minted = "minted-workerd-bearer"
		const keys = await channelSigningKeys("microsoft-teams")
		if (keys === null) {
			throw new Error("Microsoft Teams has no token proof.")
		}
		const service = fakeService(teams, { credentials: { bot: { access_token: minted } } })
		const bearers: Array<string | null> = []
		let refuse = false
		const gateway = serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: async (request) => {
				const upstream = URL.parse(request.headers.get("x-fixture-provider-url") ?? "")
				if (upstream?.href === keysUrl) {
					return Response.json({ keys: keys.keySet.keys })
				}
				if (upstream?.href === tokenUrl && request.method === "POST") {
					return Response.json({ token_type: "Bearer", expires_in: 3600, access_token: minted })
				}
				if (upstream === null) {
					return new Response(null, { status: 404 })
				}
				if (refuse) {
					return Response.json({ error: { code: "BotNotInConversationRoster" } }, { status: 403 })
				}
				bearers.push(request.headers.get("authorization"))
				const headers = new Headers(request.headers)
				headers.delete("x-fixture-provider-url")
				return service(
					new Request(upstream, { method: request.method, headers, body: await request.text() }),
				)
			},
		})
		if (!gateway.listening) {
			await once(gateway, "listening")
		}
		const address = gateway.address()
		if (address === null || typeof address === "string") {
			throw new Error("The Teams fixture did not bind a port.")
		}
		let target = ""
		const model = await startFakeOpenAIResponsesServer((request) => {
			const outcome = request.toolOutputs.at(-1)
			if (request.lastUserText === "Report later") {
				if (outcome === undefined) {
					return {
						kind: "tool_call",
						name: "write",
						arguments: { path: "/workspace/report.txt", content: "Q3 grew" },
					}
				}
				return request.toolOutputs.length === 1
					? {
							kind: "tool_call",
							name: "send_channel_message",
							arguments: { text: "Own conversation report", files: ["/workspace/report.txt"] },
						}
					: { kind: "reply", text: `Done: ${outcome}` }
			}
			if (request.lastUserText === "Intrude") {
				return outcome === undefined
					? {
							kind: "tool_call",
							name: "send_channel_message",
							arguments: { conversation_id: target, text: "Intruding" },
						}
					: { kind: "reply", text: outcome }
			}
			if (request.lastUserText.startsWith("Tell the person: ")) {
				return outcome === undefined
					? {
							kind: "tool_call",
							name: "send_channel_message",
							arguments: { text: request.lastUserText.slice("Tell the person: ".length) },
						}
					: { kind: "reply", text: "I told them." }
			}
			return { kind: "reply", text: "Teams reply" }
		})
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(model.baseUrl, model.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${address.port}`,
				oauthProviderOrigin: tokenOrigin,
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/InboundRegistrationFixture.stack.ts",
					stack: "InboundRegistrationFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const baseUrl = worker.baseUrl
			const api = piSessionHelpers({
				baseUrl: () => baseUrl,
				agentId: () => "",
				environmentId: () => "",
			})
			const [agent, outsider, environment, vault] = await Promise.all([
				api.createResource("/v1/agents", {
					name: "Teams agent",
					model: TEST_MODEL,
					tools: [
						{
							type: "agent_toolset",
							configs: [
								{ name: "send_channel_message", permission_policy: { type: "always_allow" } },
							],
						},
					],
				}),
				api.createResource("/v1/agents", { name: "Unrelated agent", model: TEST_MODEL }),
				api.createResource("/v1/environments", { name: "Teams environment" }),
				api.createResource("/v1/vaults", { display_name: "Teams vault" }),
			])
			const credential = await api.createResource(`/v1/vaults/${vault.id}/credentials`, {
				auth: {
					type: "static_secret",
					token: password,
					scope: { match: "prefix", targets: [tokenUrl] },
					send: { type: "basic", username: appId, password: "{token}" },
				},
			})
			const binding = await api.createResource<{ id: string; path: string }>(
				"/v1/inbound_channels",
				{
					type: "microsoft-teams",
					space: tenant,
					settings: { tenant },
					agent_id: agent.id,
					environment_id: environment.id,
					credential: { vault_id: vault.id, credential_id: credential.id },
				},
			)
			const deliver = async (text: string, space = conversation) => {
				const signed = await signedChannelDelivery(
					"microsoft-teams",
					{ text, id: text, space, route: tenant, base: serviceUrl },
					"",
					{ jwt: { keys, audience: appId } },
				)
				if (!signed.ok) {
					throw new Error(signed.reason)
				}
				const response = await fetch(baseUrl + binding.path, {
					method: "POST",
					headers: Object.fromEntries(signed.request.headers),
					body: await signed.request.text(),
					signal,
				})
				expect(await response.json()).toEqual({ status: "accepted" })
			}
			const texts = () =>
				service.calls.map((call) => {
					expect(call).toMatchObject({ kind: "reply", url: activities })
					return (call.body as { readonly text?: string }).text
				})

			await deliver("Hello Teams")
			await expect.poll(texts, { timeout: 60_000 }).toEqual(["Teams reply"])
			const listed = await api.apiJson<{
				readonly data: ReadonlyArray<Conversation>
				readonly next_page: string | null
			}>(`/v1/inbound_channels/${binding.id}/conversations`)
			expect(listed.status).toBe(200)
			expect(listed.body.next_page).toBeNull()
			const [stored] = listed.body.data
			expect(listed.body.data).toHaveLength(1)
			expect(stored).toMatchObject({
				type: "channel_conversation",
				channel_id: binding.id,
				kind: "direct",
			})
			if (stored === undefined) {
				throw new Error("No conversation was stored.")
			}
			target = stored.id

			await deliver("Report later")
			await expect
				.poll(texts, { timeout: 90_000 })
				.toEqual([
					"Teams reply",
					expect.stringMatching(/^Own conversation report\n\nreport\.txt: http/u),
					expect.stringMatching(
						new RegExp(`Sent message chm_[0-9a-f]{24} to conversation ${target}`, "u"),
					),
				])

			expect(await linked(baseUrl, texts()[1])).toEqual([200, "Q3 grew"])

			const messages = `/v1/inbound_channels/${binding.id}/conversations/${target}/messages`
			const send = (
				text: string,
				extra: Readonly<Record<string, string | ReadonlyArray<{ readonly file_id: string }>>> = {},
				headers: Record<string, string> = {},
				path = messages,
			) =>
				api.apiJson<{
					readonly id?: string
					readonly error?: { readonly message: string }
				}>(path, {
					method: "POST",
					body: { text, ...extra },
					headers,
				})
			const form = new FormData()
			form.append("file", new Blob(["a,b"], { type: "text/csv" }), "daily.csv")
			const uploaded = (await (
				await fetch(`${baseUrl}/v1/files`, { method: "POST", headers: AUTH_HEADERS, body: form })
			).json()) as { readonly id: string }
			const sent = await send("Daily summary", { files: [{ file_id: uploaded.id }] })
			expect(sent).toMatchObject({
				status: 201,
				body: { type: "channel_message", conversation_id: target },
			})
			expect(sent.body.id).toMatch(/^chm_[0-9a-f]{24}$/u)
			expect(texts().at(-1)).toMatch(/^Daily summary\n\ndaily\.csv: http/u)
			expect(await linked(baseUrl, texts().at(-1))).toEqual([200, "a,b"])
			expect(bearers.every((bearer) => bearer === `Bearer ${minted}`)).toBe(true)

			const delivered = service.calls.length
			for (const extra of [
				{ base: "https://smba.infra.gcc.teams.microsoft.com/amer" },
				{ space: "a:1another-conversation" },
				{ address: "https://attacker.example.com/v3/conversations" },
			]) {
				expect((await send("Elsewhere", extra)).status).toBe(400)
			}
			const foreign = await api.createResource("/v1/workspaces", { name: "Foreign workspace" })
			const theirs = await fetch(`${baseUrl}/v1/files`, {
				method: "POST",
				headers: { ...AUTH_HEADERS, [WORKSPACE_HEADER]: foreign.id },
				body: form,
			})
			const { id: file_id } = (await theirs.json()) as { readonly id: string }
			expect((await send("Not ours", { files: [{ file_id }] })).status).toBe(404)
			const unknown = `${target.slice(0, 28)}${"0".repeat(24)}`
			const otherChannel = `chc_${"0".repeat(24)}${target.slice(28)}`
			expect((await send("Unknown", {}, {}, messages.replace(target, unknown))).status).toBe(404)
			expect((await send("Moved", {}, {}, messages.replace(target, otherChannel))).status).toBe(404)
			expect((await send("Foreign", {}, { [WORKSPACE_HEADER]: foreign.id })).status).toBe(404)
			expect(
				(
					await api.apiJson(`/v1/inbound_channels/${binding.id}/conversations`, {
						headers: { [WORKSPACE_HEADER]: foreign.id },
					})
				).status,
			).toBe(404)

			const session = await api.createResource<{ readonly id: string }>("/v1/sessions", {
				agent: outsider.id,
				environment_id: environment.id,
			})
			const events = `/v1/sessions/${session.id}/events`
			const stopOf = async () =>
				(await api.listAllEvents(session.id)).findLast(
					(event) => event.type === "session.status_idle",
				)?.stop_reason?.type
			expect(
				(
					await api.apiJson(events, {
						method: "POST",
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "Intrude" }] }],
						},
					})
				).status,
			).toBe(200)
			await expect.poll(stopOf, { timeout: 60_000 }).toBe("requires_action")
			const asked = (await api.listAllEvents(session.id)).find(
				(event) => event.type.endsWith("tool_use") && event.name === "send_channel_message",
			)
			expect(asked).toMatchObject({ evaluated_permission: "ask" })
			expect(
				(
					await api.apiJson(events, {
						method: "POST",
						body: {
							events: [
								{
									type: "user.tool_confirmation",
									tool_use_id: asked?.tool_use_id,
									result: "allow",
								},
							],
						},
					})
				).status,
			).toBe(200)
			await expect.poll(stopOf, { timeout: 60_000 }).toBe("end_turn")
			const answer = (await api.listAllEvents(session.id)).findLast(
				(event) => event.type === "agent.message",
			)
			expect(answer?.content?.[0]?.text).toContain("bound to another agent")
			expect(service.calls).toHaveLength(delivered)

			refuse = true
			const removed = await send("Removed")
			expect(removed.status).toBe(409)
			expect(removed.body.error?.message).toContain("removed from the conversation")
			refuse = false
			const burst: Array<number> = []
			for (let attempt = 0; attempt < 6; attempt++) {
				burst.push((await send(`Burst ${attempt}`)).status)
			}
			const limited = burst.indexOf(429)
			expect(limited).toBeGreaterThan(0)
			expect(burst.slice(0, limited).every((status) => status === 201)).toBe(true)
			expect(burst.slice(limited).every((status) => status === 429)).toBe(true)
			expect(service.calls).toHaveLength(delivered + limited)

			// A workflow writes to the session of a conversation. Its turn answers no message of the chat.
			const other = "a:1workerd-workflow-conversation"
			const chat = () =>
				service.calls.flatMap((call) =>
					call.url === `${serviceUrl}/v3/conversations/${encodeURIComponent(other)}/activities`
						? [(call.body as { readonly text?: string }).text]
						: [],
				)
			await deliver("Start the refund", other)
			await expect.poll(chat, { timeout: 60_000 }).toEqual(["Teams reply"])
			const chats = await api.apiJson<{ readonly data: ReadonlyArray<Conversation> }>(
				`/v1/inbound_channels/${binding.id}/conversations`,
			)
			const told = chats.body.data.find(({ id }) => id !== target)?.session_id ?? ""
			const turns = async (stop: string) =>
				(await api.listAllEvents(told)).filter(
					(event) => event.type === "session.status_idle" && event.stop_reason?.type === stop,
				).length
			const runWorkflow = async (text: string) => {
				const automation = await api.createResource("/v1/automations", {
					name: text,
					start: "tell",
					nodes: {
						tell: { type: "message", session_id: told, text, then: { out: null, error: null } },
					},
				})
				await api.createResource(`/v1/automations/${automation.id}/run`, undefined)
			}
			await runWorkflow("Tell the person: Refund 12 is done.")
			await expect.poll(() => turns("end_turn"), { timeout: 60_000 }).toBe(2)
			expect(chat()).toEqual(["Teams reply", "Refund 12 is done."])

			// By default the tool asks for approval, and the chat is not told that such a turn waits.
			const asking = await api.apiJson(`/v1/agents/${agent.id}`, {
				method: "POST",
				body: { version: 1, tools: [{ type: "agent_toolset" }] },
			})
			expect(asking.status).toBe(200)
			await deliver("Refund 13 too", other)
			await expect
				.poll(chat, { timeout: 60_000 })
				.toEqual(["Teams reply", "Refund 12 is done.", "Teams reply"])
			await runWorkflow("Tell the person: Refund 13 is done.")
			await expect.poll(() => turns("requires_action"), { timeout: 60_000 }).toBe(1)
			const waiting = (await api.listAllEvents(told)).findLast(
				(event) => event.type.endsWith("tool_use") && event.name === "send_channel_message",
			)
			const approved = await api.apiJson(`/v1/sessions/${told}/events`, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.tool_confirmation",
							tool_use_id: waiting?.tool_use_id,
							result: "allow",
						},
					],
				},
			})
			expect(approved.status).toBe(200)
			await expect.poll(() => turns("end_turn"), { timeout: 60_000 }).toBe(4)
			await deliver("Thank you", other)
			await expect
				.poll(chat, { timeout: 60_000 })
				.toEqual([
					"Teams reply",
					"Refund 12 is done.",
					"Teams reply",
					"Refund 13 is done.",
					"Teams reply",
				])
		} finally {
			await worker?.stop()
			await model.close()
			await new Promise<void>((resolve) => {
				gateway.close(() => resolve())
				gateway.closeAllConnections()
			})
		}
	},
)
