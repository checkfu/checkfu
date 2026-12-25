import ringcentral from "@checkfu/integrations/services/ringcentral"
import { fakeService } from "@checkfu/integrations/testing"
import { Checkfu } from "@checkfu/sdk"
import { createHmac } from "node:crypto"
import { expect, it } from "vitest"
import { recorded, signInAt, startConnectSignIn } from "./ConnectSignInVendor.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_API_KEY } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const CLIENT = { clientId: "workerd-client", clientSecret: "client-SECRET-workerd-7c1e" }
const ORIGIN = "https://platform.ringcentral.com"
const TOKEN_URL = `${ORIGIN}/restapi/oauth/token`
const NUMBER_URL = `${ORIGIN}/restapi/v1.0/account/~/extension/~/phone-number`
const REPLY_URL = `${ORIGIN}/fixture/channel/replies`
const ACTION = "list_one_extension_phone_number"
const SIGNING_SECRET = "fixture-link-channel-signing-key"
const REPLY_TOKEN = "fixture-link-channel-reply-token"
const BOT = "link-bot-account"
const LINK = /http:\/\/[^\s/]+\/connect\/cns_tok_[\w-]+\.[\w-]+/u

it(
	"hands a new channel sender a sign-in link in the chat and uses the account they connect from their next message",
	{ tags: ["acceptance"], timeout: 720_000 },
	async ({ signal }) => {
		const vendor = fakeService(ringcentral, { credentials: {}, oauth: { ringex_oauth: CLIENT } })
		const { seen, issued, answer } = recorded(vendor, TOKEN_URL)
		const replies: Array<{ readonly room: string; readonly message: string }> = []
		const model = await startFakeOpenAIResponsesServer((request) => {
			const [found, called, link] = request.toolOutputs
			if (found === undefined) {
				return { kind: "tool_call", name: "tool_search", arguments: { query: ACTION } }
			}
			if (called === undefined) {
				return {
					kind: "tool_call",
					name: `mcp__ringcentral__${ACTION}`,
					arguments: { query: { page: "1", perPage: "1" } },
				}
			}
			if (link !== undefined) {
				return { kind: "reply", text: `Sign in first: ${LINK.exec(link)?.[0] ?? link}` }
			}
			return called.includes('request_connection with service "ringcentral"') &&
				request.toolNames.includes("request_connection")
				? { kind: "tool_call", name: "request_connection", arguments: { service: "ringcentral" } }
				: { kind: "reply", text: `The number is on file, ${request.lastUserText}` }
		})
		const stack = await startConnectSignIn(
			ORIGIN,
			async (request) => {
				if (request.url === REPLY_URL) {
					if (request.headers.get("authorization") !== `Bearer ${REPLY_TOKEN}`) {
						return new Response(null, { status: 403 })
					}
					replies.push((await request.json()) as (typeof replies)[number])
					return Response.json({ id: "fixture-reply" })
				}
				if (!request.url.startsWith(NUMBER_URL)) {
					return answer(request)
				}
				seen.push({
					url: request.url,
					authorization: request.headers.get("authorization"),
					form: {},
				})
				return Response.json({ records: [] })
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
			const toolset = await client.catalogEntries.openapiDocument.retrieve("ringcentral", {
				action: ACTION,
			})
			const [agent, environment, botVault] = await Promise.all([
				client.agents.create({
					name: "Phone number reader",
					model: TEST_MODEL,
					tools: [toolset],
				}),
				client.environments.create({ name: "Link channel workspace" }),
				client.vaults.create({ display_name: "Channel bot" }),
			])
			const botCredential = await client.vaults.credentials.create(botVault.id, {
				auth: {
					type: "static_secret",
					token: REPLY_TOKEN,
					scope: { match: "exact", targets: [REPLY_URL] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			const channel = await client.inboundChannels.create({
				type: "custom",
				identity_id: BOT,
				agent_id: agent.id,
				environment_id: environment.id,
				signing_secret: SIGNING_SECRET,
				credential: { vault_id: botVault.id, credential_id: botCredential.id },
				sender_vaults: { type: "create" },
				connection_requests: { type: "reply" },
				options: {
					verifier: "hmac_header",
					algorithm: "hmac_sha256",
					encoding: "hex",
					signature_header: "X-Fixture-Channel-Signature",
					signature_prefix: "sha256=",
					kind: "direct",
					event_path: "event",
					message_event: "message",
					message_id: "id",
					account: "recipient.account",
					space: "recipient.room",
					sender: "author",
					text: "text",
					reply_url: REPLY_URL,
					reply_space: "room",
					reply_text: "message",
					reply_response_id: "id",
					reply_idempotency_key: "required",
				},
			})
			// Nothing is made for a sender before they write: the only vault is the bot's.
			expect((await client.inboundChannels.identities.list(channel.id)).data).toEqual([])
			expect((await client.vaults.list()).data.map(({ id }) => id)).toEqual([botVault.id])

			let sent = 0
			const say = async (sender: string, words: string) => {
				sent += 1
				const body = JSON.stringify({
					event: "message",
					id: `message-${sent}`,
					recipient: { account: BOT, room: `room-of-${sender}` },
					author: sender,
					text: words,
				})
				const response = await fetch(stack.baseUrl + channel.path, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-fixture-channel-signature": `sha256=${createHmac("sha256", SIGNING_SECRET).update(body).digest("hex")}`,
					},
					body,
					signal,
				})
				expect(await response.json()).toEqual({ status: "accepted" })
				await expect.poll(() => replies, { timeout: 120_000 }).toHaveLength(sent)
				const reply = replies.at(-1)
				expect(reply?.room).toBe(`room-of-${sender}`)
				const [conversation, ...rest] = (
					await client.inboundChannels.listConversations(channel.id, { sender })
				).data
				expect(rest).toEqual([])
				expect(conversation).toMatchObject({ kind: "direct", sender })
				return { message: reply?.message ?? "", session: conversation?.session_id ?? "" }
			}
			const calls = () => seen.filter(({ url }) => url.startsWith(NUMBER_URL))
			const vaultOf = async (sender: string) => {
				const identity = (await client.inboundChannels.identities.list(channel.id)).data.find(
					(linked) => linked.sender === sender,
				)
				expect(identity?.vault_ids).toHaveLength(1)
				return identity?.vault_ids[0] ?? ""
			}
			// The person follows the link in the chat and signs in at the vendor.
			const signIn = async (message: string) => {
				const link = LINK.exec(message)?.[0]
				expect(link, message).toBeDefined()
				expect(new URL(link ?? "").origin).toBe(new URL(stack.baseUrl).origin)
				await signInAt(
					stack,
					vendor,
					"ringcentral",
					ORIGIN,
					new URL(link ?? "").pathname,
					registered.redirect_uri,
					"ringex_oauth",
				)
			}

			const asked = await say("first-person", "What is my number?")
			expect(asked.message).toMatch(/^Sign in first: http/u)
			expect(calls()).toEqual([])
			const firstVault = await vaultOf("first-person")
			expect(await client.vaults.retrieve(firstVault)).toMatchObject({
				metadata: { channel_id: channel.id, channel_sender: "first-person" },
			})
			expect((await client.sessions.retrieve(asked.session)).vault_ids).toEqual([firstVault])
			expect((await client.vaults.credentials.list(firstVault)).data).toEqual([])

			await signIn(asked.message)
			expect(issued).toHaveLength(1)
			expect(
				(await client.vaults.credentials.list(firstVault)).data.map(({ auth }) => auth.type),
			).toEqual(["api_oauth"])

			// The same conversation's next message reaches the API with the account just connected.
			const answered = await say("first-person", "And now?")
			expect(answered).toEqual({
				message: "The number is on file, And now?",
				session: asked.session,
			})
			expect(calls().map(({ authorization }) => authorization)).toEqual([
				`Bearer ${issued[0]?.access_token}`,
			])

			// A second sender has a vault of their own, so the first's account is out of their reach.
			const other = await say("second-person", "What is my number?")
			expect(other.message).toMatch(/^Sign in first: http/u)
			expect(other.session).not.toBe(asked.session)
			expect(calls()).toHaveLength(1)
			const secondVault = await vaultOf("second-person")
			expect(secondVault).not.toBe(firstVault)
			expect((await client.vaults.credentials.list(secondVault)).data).toEqual([])
			await signIn(other.message)
			expect(issued).toHaveLength(2)
			expect((await say("second-person", "And now?")).session).toBe(other.session)
			expect(calls().map(({ authorization }) => authorization)).toEqual(
				issued.map(({ access_token }) => `Bearer ${access_token}`),
			)
			expect(new Set(issued.map(({ access_token }) => access_token)).size).toBe(2)

			for (const session of [asked.session, other.session]) {
				const events = await listAllEvents(session)
				expect(
					events.filter(({ type }) => type === "agent.mcp_tool_result").map((e) => e.is_error),
					JSON.stringify(events),
				).toEqual([true, false])
				text += JSON.stringify(events)
			}
		} finally {
			text += await stack.stop()
			await model.close()
		}
		expect(issued).toHaveLength(2)
		for (const tokens of issued) {
			expect(text).not.toContain(tokens.access_token)
			expect(text).not.toContain(tokens.refresh_token)
		}
		expect(text).not.toContain(CLIENT.clientSecret)
		expect(text).not.toContain(REPLY_TOKEN)
	},
)
