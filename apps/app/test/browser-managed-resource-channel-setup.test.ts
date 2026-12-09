import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"sets up a managed channel from catalog fields and monitors it without showing callback secrets",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the managed channel setup journey.")
		const apiKey = "ck_resource_setup_fixture"
		const source = "microsoft-teams"
		const tenant = "2432b57b-0abd-43db-aa7b-16eadd115d34"
		const team = "fbe2bf47-16c8-47cf-b4a5-4b9b187c508b"
		const space = "19:dashboard-fixture@thread.tacv2"
		const id = "inc_" + "7".repeat(24)
		const agent = {
			id: "agt_channel",
			name: "Intake agent",
			version: 1,
			archived_at: null,
			model: { id: "gpt-4o-mini" },
		}
		const environment = {
			id: "env_channel",
			name: "Resource environment",
			version: 1,
			archived_at: null,
		}
		const vault = { id: "vlt_channel", display_name: "Message Vault", archived_at: null }
		const origin = "https://graph.microsoft.com"
		const identity = origin + "/v1.0/me"
		const subscriptions = origin + "/v1.0/subscriptions"
		const messages = `${origin}/v1.0/teams/${team}/channels/${encodeURIComponent(space)}/messages`
		const credential = {
			id: "vcr_scoped",
			display_name: "Scoped channel",
			custody: "held",
			archived_at: null,
			updated_at: "2026-12-09T00:00:00Z",
			auth: {
				type: "static_secret",
				scope: { match: "prefix", targets: [identity, subscriptions, messages] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			},
		}
		const created = {
			id,
			type: source,
			path: `/v1/incoming/${id}`,
			space: tenant,
			agent_id: agent.id,
			environment_id: environment.id,
			bot_user_id: agent.id,
		}
		let writes = 0
		let revokes = 0
		let resource_state = "pending"
		const forward: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			const { pathname } = new URL(request.url)
			expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
			if (request.method === "POST" && pathname === "/v1/inbound_channels") {
				writes += 1
				expect(await request.json()).toEqual({
					type: source,
					space: tenant,
					agent_id: agent.id,
					environment_id: environment.id,
					resource_subscription: { tenant, inputs: { team, channel: space } },
					credential: { vault_id: vault.id, credential_id: credential.id },
				})
				return Response.json({ ...created, resource_state }, { status: 201 })
			}
			if (pathname === `/v1/inbound_channels/${id}`) {
				if (request.method === "DELETE") {
					revokes += 1
					return Response.json({ id, type: "inbound_channel_deleted" })
				}
				return revokes === 0
					? Response.json({ ...created, resource_state })
					: new Response(null, { status: 404 })
			}
			let data: ReadonlyArray<unknown> = []
			switch (pathname) {
				case "/v1/agents":
					data = [agent]
					break
				case "/v1/environments":
					data = [environment]
					break
				case "/v1/vaults":
					data = [vault]
					break
				case `/v1/vaults/${vault.id}/credentials`:
					data = [
						credential,
						{
							...credential,
							id: "vcr_partial",
							display_name: "Missing subscription scope",
							auth: {
								...credential.auth,
								scope: { match: "prefix", targets: [identity, messages] },
							},
						},
						{
							...credential,
							id: "vcr_archived",
							display_name: "Archived key",
							archived_at: credential.updated_at,
						},
					]
					break
			}
			return Response.json({ data, next_page: null })
		}
		await withDashboard(
			forward,
			(base) =>
				withChrome(chrome, async ({ evaluate, send }) => {
					await send("Page.navigate", {
						url: `${base}/integrations?view=catalog&channel=${source}`,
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
					await send("Emulation.setDeviceMetricsOverride", {
						width: 390,
						height: 780,
						deviceScaleFactor: 1,
						mobile: false,
					})
					await field("tenant", tenant)
					await field("resource-team", team)
					await field("resource-channel", space)
					await field("agent", agent.id)
					await field("environment", environment.id)
					await field("vault", vault.id)
					await field("credential", credential.id)
					expect(
						await evaluate<string>(
							'document.getElementById("form-channel-credential").textContent',
						),
					).not.toMatch(/Archived key|Missing subscription scope/u)
					expect(
						await evaluate<boolean>('document.querySelector("[name=signing_secret]") === null'),
					).toBe(true)
					await click("Create channel")
					const visible = (label: string) =>
						until(
							() =>
								evaluate<boolean>(
									`document.querySelector("main")?.innerText.includes(${JSON.stringify(label)})`,
								),
							label,
						)
					await visible("Registration pending")
					resource_state = "registered"
					await visible("Channel registered")
					await send("Page.reload")
					await visible("Channel registered")
					expect(
						await evaluate<boolean>("document.documentElement.scrollWidth <= innerWidth"),
					).toBe(true)
					await click("Revoke channel")
					await click("Keep channel")
					expect(revokes).toBe(0)
					await click("Revoke channel")
					await click("Confirm revoke")
					await until(
						() =>
							evaluate<boolean>('new URL(location.href).searchParams.get("channel_id") === null'),
						"revoked channel cleared",
					)
					expect(writes).toBe(1)
					expect(revokes).toBe(1)
				}),
			apiKey,
		)
	},
)
