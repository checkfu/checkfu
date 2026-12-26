import assert from "node:assert/strict"
import { BEARER_SEND } from "@checkfu/sdk/CredentialTargetUrl"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome).each([
	{ verifier: "standard_webhooks", hmac: false },
	{ verifier: "hmac_header", hmac: true },
])(
	"creates and revokes a custom $verifier channel with a scoped reply credential",
	{ timeout: 90_000, tags: ["acceptance"] },
	async ({ verifier, hmac }) => {
		assert.ok(chrome, "Set CHROME_PATH to run the custom channel setup journey.")
		const apiKey = "ck_custom_channel_fixture"
		const replyUrl = "https://relay.example.com/v1/replies"
		const signingSecret = "fixture-signing-secret"
		const replySecret = "fixture-reply-secret"
		const id = "inc_" + "8".repeat(24)
		const path = `/v1/incoming/${id}`
		const callback = `https://api.test${path}`
		const author = "author-one"
		const channel = {
			id,
			type: "custom",
			path,
			identity_id: "workspace-one",
			senders: { type: "listed", ids: [author] },
			agent_updates: "follow",
			bot_user_id: "workspace-one",
			agent_id: "agt_channel",
			environment_id: "env_channel",
		}
		const vault = { id: "vlt_channel", display_name: "Message Vault", archived_at: null }
		const credential = {
			id: "vcr_scoped",
			display_name: "Reply key",
			custody: "held",
			archived_at: null,
			updated_at: "2026-12-09T00:00:00Z",
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: [replyUrl] },
				send: BEARER_SEND,
			},
		}
		const mappings = {
			event_path: "type",
			message_event: "message",
			message_id: "id",
			account: "workspace",
			space: "room",
			sender: "author",
			text: "text",
			reply_url: replyUrl,
			reply_space: "room",
			reply_text: "message",
			...(hmac
				? {
						signature_header: "X-Relay-Signature",
						algorithm: "hmac_sha256",
						encoding: "hex",
						signature_prefix: "HMAC ",
						reply_idempotency_key: "required",
					}
				: {}),
		}
		let creates = 0
		const keys = new Set<string | null>()
		let revokes = 0
		const readRows = new Map([
			[
				"/v1/agents",
				[
					{
						id: channel.agent_id,
						name: "Inbox",
						version: 1,
						archived_at: null,
						model: { id: "gpt-4o-mini" },
					},
				],
			],
			[
				"/v1/environments",
				[{ id: channel.environment_id, name: "Runtime", version: 1, archived_at: null }],
			],
			["/v1/vaults", [vault]],
			[
				`/v1/vaults/${vault.id}/credentials`,
				[
					credential,
					{
						...credential,
						id: "vcr_other",
						display_name: "Other key",
						auth: {
							...credential.auth,
							scope: { match: "exact", targets: ["https://relay.example.com/other"] },
						},
					},
				],
			],
		] satisfies ReadonlyArray<readonly [string, ReadonlyArray<object>]>)
		await withDashboard(
			async (input, init) => {
				const request = new Request(input, init)
				const { pathname } = new URL(request.url)
				expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
				if (request.method === "POST" && pathname === "/v1/inbound_channels") {
					expect(await request.json()).toEqual({
						type: "custom",
						agent_id: channel.agent_id,
						environment_id: channel.environment_id,
						identity_id: channel.identity_id,
						senders: channel.senders,
						credential: { vault_id: vault.id, credential_id: credential.id },
						signing_secret: signingSecret,
						...(hmac ? {} : { reply_signing_secret: replySecret }),
						options: { ...mappings, kind: "direct", verifier },
					})
					creates += 1
					keys.add(request.headers.get("idempotency-key"))
					if (creates === 1) {
						return Response.json({ error: { message: "Bad gateway." } }, { status: 502 })
					}
					return Response.json(channel, { status: 201 })
				}
				if (pathname === `/v1/inbound_channels/${id}`) {
					if (request.method === "DELETE") {
						revokes += 1
						return Response.json({ id, type: "inbound_channel_deleted" })
					}
					return revokes === 0 ? Response.json(channel) : new Response(null, { status: 404 })
				}
				return Response.json({ data: readRows.get(pathname) ?? [], next_page: null })
			},
			(origin) =>
				withChrome(chrome, async ({ evaluate, send }) => {
					await send("Page.navigate", {
						url: `${origin}/integrations?view=catalog&category=channel`,
					})
					await enterDashboardKey({ evaluate, send }, apiKey)
					const click = (label: string) =>
						until(
							() =>
								evaluate<boolean>(`
				[...document.querySelectorAll("a,button")].some(el => {
					if (el.disabled || el.textContent.trim() !== ${JSON.stringify(label)}) return false;
					el.click(); return true;
				})`),
							label,
						)
					const field = (id: string, value: string) =>
						until(
							() =>
								evaluate<boolean>(`
				(() => {
					const el = document.getElementById(${JSON.stringify(id)});
					if (!el || el.disabled || (el.tagName === "SELECT" && ![...el.options].some(o => o.value === ${JSON.stringify(value)}))) return false;
					el.value = ${JSON.stringify(value)};
					el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
					return true;
				})()`),
							id,
						)
					await click("Sign in")
					await click("Set up a custom channel")
					await field("custom-channel-verifier", "hmac_header")
					await until(
						() => evaluate<boolean>('!!document.getElementById("custom-channel-signature_header")'),
						"HMAC signature fields",
					)
					await field("custom-channel-verifier", verifier)
					await field("custom-binding-account", channel.identity_id)
					await field("custom-binding-sender", author)
					for (const [id, value] of Object.entries(mappings)) {
						await field(`custom-channel-${id}`, value)
					}
					await field("form-channel-agent", channel.agent_id)
					await field("form-channel-environment", channel.environment_id)
					await field("form-channel-vault", vault.id)
					await field("form-channel-credential", credential.id)
					expect(
						await evaluate<string>(
							'document.getElementById("form-channel-credential").textContent',
						),
					).not.toContain("Other key")
					await field("custom-channel-secret", signingSecret)
					if (!hmac) {
						await field("custom-channel-reply-secret", replySecret)
					}
					await click("Create channel")
					await until(
						() =>
							evaluate<boolean>(
								`document.querySelector("main")?.innerText.includes("The channel may have been created.")`,
							),
						"the unknown outcome",
					)
					await click("Create channel")
					const receipt = () =>
						until(
							() =>
								evaluate<boolean>(`
				document.querySelector("main")?.innerText.includes(${JSON.stringify(callback)})
					&& new URL(location.href).searchParams.get("channel_id") === ${JSON.stringify(id)}`),
							"saved callback and management link",
						)
					await receipt()
					expect(await evaluate<string>("document.body.innerText")).not.toContain(signingSecret)
					expect(await evaluate<string>("document.body.innerText")).not.toContain(replySecret)
					await send("Page.reload")
					await receipt()
					await click("Revoke")
					await click("Revoke channel")
					await until(
						() =>
							evaluate<boolean>('new URL(location.href).searchParams.get("channel_id") === null'),
						"revoked channel",
					)
					expect(creates).toBe(2)
					expect([...keys]).toEqual([expect.stringMatching(/^\S{1,128}$/u)])
					expect(revokes).toBe(1)
				}),
			apiKey,
		)
	},
)
