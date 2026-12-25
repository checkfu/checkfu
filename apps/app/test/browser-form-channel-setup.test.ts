import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"opens a catalog message lookup, filters its Vault scopes and manages the exact callback",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the channel setup journey.")
		const apiKey = "ck_channel_setup_fixture"
		const source = "twilio"
		const account = "AC" + "b".repeat(32)
		const recipient = "+18005551212"
		const sender = "+14158675310"
		const secret = "fixture-inbound-secret"
		const id = "inc_" + "9".repeat(24)
		const callback = `https://incoming.example.com/v1/incoming/${id}`
		const scopedApi = `https://api.twilio.com/2010-04-01/Accounts/${account}/`
		const time = "2026-12-09T00:00:00Z"
		const vault = { id: "vlt_channel", display_name: "Message Vault", archived_at: null }
		const credential = {
			id: "vcr_scoped",
			display_name: "Scoped account",
			custody: "held",
			archived_at: null,
			updated_at: time,
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: [scopedApi] },
				send: { type: "basic", username: account, password: "{token}" },
			},
		}
		const created = {
			id,
			type: source,
			path: `/v1/incoming/${id}`,
			receiver_url: callback,
			recipient,
			identity_id: account,
			senders: { type: "listed", ids: [sender] },
			agent_id: "agt_channel",
			environment_id: "env_channel",
			agent_updates: "follow",
			bot_user_id: account,
		}
		let writes = 0
		let revokes = 0
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const { pathname } = new URL(request.url)
			expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
			if (request.method === "POST" && pathname === "/v1/inbound_channels") {
				writes += 1
				expect(await request.json()).toEqual({
					type: source,
					identity_id: account,
					recipient,
					senders: { type: "listed", ids: [sender] },
					agent_id: created.agent_id,
					environment_id: created.environment_id,
					signing_secret: secret,
					credential: { vault_id: vault.id, credential_id: credential.id },
				})
				return Response.json(created, { status: 201 })
			}
			if (pathname === `/v1/inbound_channels/${id}`) {
				if (request.method === "DELETE") {
					revokes += 1
					return Response.json({ id, type: "inbound_channel_deleted" })
				}
				return revokes === 0 ? Response.json(created) : new Response(null, { status: 404 })
			}
			const data =
				pathname === "/v1/agents"
					? [
							{
								id: created.agent_id,
								name: "Intake agent",
								version: 1,
								archived_at: null,
								model: { id: "gpt-4o-mini" },
							},
						]
					: pathname === "/v1/environments"
						? [
								{
									id: created.environment_id,
									name: "Inbox environment",
									version: 1,
									archived_at: null,
								},
							]
						: pathname === "/v1/vaults"
							? [vault]
							: pathname === `/v1/vaults/${vault.id}/credentials`
								? [
										credential,
										{
											...credential,
											id: "vcr_archived",
											display_name: "Archived key",
											archived_at: time,
										},
										{
											...credential,
											id: "vcr_lookup_missing",
											display_name: "Missing message read scope",
											auth: {
												...credential.auth,
												scope: {
													match: "prefix",
													targets: [
														scopedApi + "Messages.json",
														scopedApi + "IncomingPhoneNumbers.json",
													],
												},
											},
										},
									]
								: []
			return Response.json({ data, next_page: null })
		}
		await withDashboard(
			forward,
			(origin) =>
				withChrome(chrome, async ({ evaluate, send }) => {
					await send("Page.navigate", {
						url: `${origin}/integrations?view=catalog&category=channel&q=twilio&setup=true`,
					})
					await enterDashboardKey({ evaluate, send }, apiKey)
					const click = (label: string) =>
						until(
							() =>
								evaluate<boolean>(
									`[...document.querySelectorAll("a,button")].some(el => {
					if (el.disabled || (el.getAttribute("aria-label") ?? el.textContent.trim()) !== ${JSON.stringify(label)}) return false;
					el.click(); return true;
				})`,
								),
							label,
						)
					const field = (name: string, value: string) =>
						until(
							() =>
								evaluate<boolean>(
									`(() => {
					const el = document.getElementById(${JSON.stringify("form-channel-" + name)});
					if (!el || el.disabled || (el.tagName === "SELECT" && ![...el.options].some(o => o.value === ${JSON.stringify(value)}))) return false;
					el.value = ${JSON.stringify(value)};
					el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
					return true;
				})()`,
								),
							name,
						)
					await click("Sign in")
					await click("Set up Twilio channel")
					await send("Emulation.setDeviceMetricsOverride", {
						width: 390,
						height: 780,
						deviceScaleFactor: 1,
						mobile: false,
					})
					await field("account", account)
					await field("recipient", recipient)
					await field("sender", sender)
					await field("agent", created.agent_id)
					await field("environment", created.environment_id)
					await field("vault", vault.id)
					await field("credential", credential.id)
					expect(
						await evaluate<string>(
							'document.getElementById("form-channel-credential").textContent',
						),
					).not.toMatch(/Archived key|Missing message read scope/u)
					await field("secret", secret)
					await click("Create channel")
					const revealed = () =>
						until(
							() =>
								evaluate<boolean>(
									`document.querySelector("main")?.innerText.includes(${JSON.stringify(callback)}) && new URL(location.href).searchParams.get("channel_id") === ${JSON.stringify(id)}`,
								),
							"the exact callback and its management link",
						)
					await revealed()
					expect(
						await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
					).toBe(true)
					expect(
						await evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(secret)})`),
					).toBe(false)
					await send("Page.reload")
					await revealed()
					await click("Revoke")
					await click("Cancel")
					expect(revokes).toBe(0)
					await click("Revoke")
					await click("Revoke channel")
					await until(
						() =>
							evaluate<boolean>('new URL(location.href).searchParams.get("channel_id") === null'),
						"revoked channel cleared",
					)
					expect(writes).toBe(1)
					expect(revokes).toBe(1)
					await click("Integration catalog")
					await until(
						() =>
							evaluate<boolean>(
								'document.getElementById("integration-search")?.value === "twilio"',
							),
						"the catalog query restored",
					)
				}),
			apiKey,
		)
	},
)
