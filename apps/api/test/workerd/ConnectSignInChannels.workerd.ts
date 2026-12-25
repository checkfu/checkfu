import ringcentral from "@checkfu/integrations/services/ringcentral"
import { fakeService } from "@checkfu/integrations/testing"
import { Checkfu } from "@checkfu/sdk"
import { createHmac } from "node:crypto"
import { expect, it } from "vitest"
import { connect, recorded, startConnectSignIn } from "./ConnectSignInVendor.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { TEST_API_KEY } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const CLIENT = { clientId: "workerd-client", clientSecret: "client-SECRET-workerd-7c1e" }
const ORIGIN = "https://platform.ringcentral.com"
const TOKEN_URL = `${ORIGIN}/restapi/oauth/token`
const NUMBER_URL = `${ORIGIN}/restapi/v1.0/account/~/extension/~/phone-number`
const REPLY_URL = `${ORIGIN}/fixture/channel/replies`
const ACTION = "list_one_extension_phone_number"
const SIGNING_SECRET = "fixture-linked-channel-signing-key"
const REPLY_TOKEN = "fixture-linked-channel-reply-token"
const BOT = "linked-bot-account"

it(
	"runs each linked channel sender's conversation with the account that sender connected",
	{ tags: ["acceptance"], timeout: 720_000 },
	async ({ signal }) => {
		const vendor = fakeService(ringcentral, { credentials: {}, oauth: { ringex_oauth: CLIENT } })
		const { seen, issued, answer } = recorded(vendor, TOKEN_URL)
		const replies: Array<{ readonly room: string; readonly message: string }> = []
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
					return { kind: "reply", text: `The number is on file, ${request.lastUserText}` }
			}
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
			const registered = await client.oauthClients.create({
				service: "ringcentral",
				client_id: CLIENT.clientId,
				client_secret: CLIENT.clientSecret,
			})
			const people: Array<{
				readonly sender: string
				readonly vault: string
				readonly token: string
			}> = []
			for (const sender of ["first-person", "second-person"]) {
				const vault = await client.vaults.create({ display_name: `End user ${sender}` })
				await connect(
					stack,
					vendor,
					"ringcentral",
					ORIGIN,
					vault.id,
					registered.redirect_uri,
					"ringex_oauth",
				)
				people.push({ sender, vault: vault.id, token: issued.at(-1)?.access_token ?? "" })
			}
			expect(new Set(people.map(({ token }) => token)).size).toBe(2)
			expect(issued).toHaveLength(2)

			const toolset = await client.catalogEntries.openapiDocument.retrieve("ringcentral", {
				action: ACTION,
			})
			const [agent, environment, botVault] = await Promise.all([
				client.agents.create({
					name: "Phone number reader",
					model: TEST_MODEL,
					tools: [toolset],
				}),
				client.environments.create({ name: "Linked channel workspace" }),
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
				senders: { type: "linked" },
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
			const identities = client.inboundChannels.identities
			for (const { sender, vault } of people) {
				expect(await identities.create(channel.id, { sender, vault_ids: [vault] })).toMatchObject({
					type: "channel_identity",
					channel_id: channel.id,
					sender,
					vault_ids: [vault],
				})
			}
			await expect(
				identities.create(channel.id, {
					sender: people[0]?.sender ?? "",
					vault_ids: [people[1]?.vault ?? ""],
				}),
			).rejects.toMatchObject({ status: 409 })
			expect(
				(await identities.list(channel.id)).data.map(({ sender }) => sender).toSorted(),
			).toEqual(people.map(({ sender }) => sender))

			const deliver = async (sender: string) => {
				const body = JSON.stringify({
					event: "message",
					id: `message-from-${sender}`,
					recipient: { account: BOT, room: `room-of-${sender}` },
					author: sender,
					text: sender,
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
				return (await response.json()) as unknown
			}
			const calls = () => seen.filter(({ url }) => url.startsWith(NUMBER_URL))
			for (const [index, { sender, token }] of people.entries()) {
				expect(await deliver(sender)).toEqual({ status: "accepted" })
				await expect.poll(() => replies, { timeout: 120_000 }).toHaveLength(index + 1)
				expect(replies.at(-1)).toEqual({
					room: `room-of-${sender}`,
					message: `The number is on file, ${sender}`,
				})
				// The API call the sender's turn made carried the token that sender's sign-in issued.
				expect(calls()).toHaveLength(index + 1)
				expect(calls().at(-1)?.authorization).toBe(`Bearer ${token}`)
			}
			expect(await deliver("unlinked-person")).toEqual({ status: "ignored" })

			const conversations = await client.inboundChannels.listConversations(channel.id)
			expect(conversations.data).toHaveLength(2)
			for (const { sender, vault } of people) {
				const [own, ...rest] = (
					await client.inboundChannels.listConversations(channel.id, { sender })
				).data
				expect(rest).toEqual([])
				expect(own).toMatchObject({ kind: "direct", sender, space: `room-of-${sender}` })
				const session = await client.sessions.retrieve(own?.session_id ?? "")
				expect(session.vault_ids).toEqual([vault])
				expect(session.mcp_server_credentials).toMatchObject([
					{ mcp_server_name: toolset.name, vault_id: vault },
				])
			}
			expect(
				(await client.inboundChannels.listConversations(channel.id, { sender: "unlinked-person" }))
					.data,
			).toEqual([])
			expect(calls()).toHaveLength(2)
			expect(issued).toHaveLength(2)
		} finally {
			text += await stack.stop()
			await model.close()
		}
		for (const tokens of issued) {
			expect(text).not.toContain(tokens.access_token)
			expect(text).not.toContain(tokens.refresh_token)
		}
		expect(text).not.toContain(CLIENT.clientSecret)
		expect(text).not.toContain(REPLY_TOKEN)
	},
)
