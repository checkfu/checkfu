import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"puts an agent on Slack from its page, shows what is left at Slack and sees the first message",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		assert.ok(chrome, "Set CHROME_PATH to run the agent channel journey.")
		const apiKey = "ck_agent_channel_fixture"
		const token = "xoxb-agent-channel-fixture"
		const signingSecret = "agent-channel-signing-secret"
		const at = "2026-12-14T00:00:00Z"
		const agent = "agt_channel"
		const id = "inc_" + "7".repeat(24)
		const receiver = `https://api.test/v1/incoming/${id}`
		const manifest = '{"display_information":{"name":"Inbox"}}'
		const createUrl = "https://api.slack.com/apps?new_app=1"
		const slack = {
			id: "slack",
			name: "Slack",
			kinds: ["channel"],
			tier: "curated",
			categories: [],
			api: {
				settings: [],
				credentials: [{ id: "bot_token", label: "Slack bot token", checkable: true }],
			},
			channel: {
				inputs: ["application_id", "signing_secret"],
				credential: "bot_token",
				registration: "manual",
				manifest: true,
				actions: true,
				typing: true,
				steps: ["Request URL: {events_url}"],
			},
		}
		const channel = {
			id,
			type: "slack",
			agent_id: agent,
			environment_id: "env_channel",
			application_id: "A0123",
			bot_user_id: "U0BOT",
			path: `/v1/incoming/${id}`,
			receiver_url: receiver,
			registration: { status: "manual" },
			setup: {
				steps: [`Enter this address as the Request URL: ${receiver}`],
				values: { receiver_url: receiver },
				manifest: { format: "json", body: manifest, create_url: createUrl },
			},
		}
		let channels: ReadonlyArray<typeof channel> = []
		let conversations: ReadonlyArray<object> = []
		await withDashboard(
			async (input, init) => {
				const request = new Request(input, init)
				const { pathname } = new URL(request.url)
				expect(request.headers.get("authorization")).toBe(`Bearer ${apiKey}`)
				switch (pathname) {
					case `/v1/agents/${agent}`:
						return Response.json({
							type: "agent",
							metadata: {},
							harness: "pi",
							id: agent,
							version: 1,
							name: "Inbox",
							model: { id: "claude-sonnet-5-5" },
							system: null,
							description: null,
							mcp_servers: [],
							skills: [],
							subagents: null,
							tools: [],
							created_at: at,
							updated_at: at,
							archived_at: null,
						})
					case "/v1/catalog_entries":
						return Response.json({ data: [{ id: "slack", name: "Slack" }], next_page: null })
					case "/v1/catalog_entries/slack":
						return Response.json(slack)
					case "/v1/environments":
						return Response.json({
							data: [
								{
									id: "env_channel",
									type: "environment",
									name: "Runtime",
									version: 1,
									description: null,
									metadata: {},
									runner_key: null,
									config: { type: "cloud", networking: { type: "unrestricted" } },
									created_at: at,
									updated_at: at,
									archived_at: null,
								},
							],
							next_page: null,
						})
					case "/v1/vaults":
						return request.method === "POST"
							? Response.json(
									{ id: "vlt_new", type: "vault", display_name: "Channel credentials" },
									{ status: 201 },
								)
							: Response.json({ data: [], next_page: null })
					case "/v1/vaults/vlt_new/catalog_credentials":
						expect(await request.json()).toEqual({
							service: "slack",
							credential: "bot_token",
							token,
						})
						return Response.json({ id: "vcr_slack" }, { status: 201 })
					case "/v1/inbound_channels":
						if (request.method === "POST") {
							expect(await request.json()).toEqual({
								type: "slack",
								agent_id: agent,
								environment_id: "env_channel",
								credential: { vault_id: "vlt_new", credential_id: "vcr_slack" },
								application_id: "A0123",
								signing_secret: signingSecret,
							})
							channels = [channel]
							return Response.json(channel, { status: 201 })
						}
						return Response.json({ data: channels, next_page: null })
					case `/v1/inbound_channels/${id}`:
						return Response.json(channel)
					case `/v1/inbound_channels/${id}/conversations`:
						return Response.json({ data: conversations, next_page: null })
					default:
						return Response.json({ data: [], next_page: null })
				}
			},
			(origin) =>
				withChrome(chrome, async ({ evaluate, send }) => {
					await send("Page.navigate", { url: `${origin}/agents/${agent}` })
					await enterDashboardKey({ evaluate, send }, apiKey)
					const click = (label: string) =>
						until(
							() =>
								evaluate<boolean>(`
				[...document.querySelectorAll("a,button")].some(el => {
					const name = el.getAttribute("aria-label") ?? el.textContent.trim();
					if (el.disabled || name !== ${JSON.stringify(label)}) return false;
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
					if (!el || el.disabled) return false;
					el.value = ${JSON.stringify(value)};
					el.dispatchEvent(new Event("input", { bubbles: true }));
					return true;
				})()`),
							id,
						)
					const text = (value: string) =>
						until(
							() =>
								evaluate<boolean>(
									`document.querySelector("main")?.innerText.includes(${JSON.stringify(value)})`,
								),
							value,
						)
					await click("Sign in")
					await click("Channels")
					await text("This agent is not on any channel yet.")
					await click("Add channel")
					await click("Add Slack channel")
					await text("Add Slack channel")
					await field("channel-token", token)
					await field("channel-application_id", "A0123")
					await field("channel-signing_secret", signingSecret)
					await click("Connect")
					await text("Still to do at Slack")
					await text(`Enter this address as the Request URL: ${receiver}`)
					expect(
						await evaluate<string>(
							`[...document.querySelectorAll("a")].find(a => a.textContent === "Open in Slack")?.href`,
						),
					).toBe(createUrl)
					await text("Waiting for the first message…")
					const page = await evaluate<string>("document.documentElement.outerHTML")
					expect(page).not.toContain(token)
					expect(page).not.toContain(signingSecret)
					conversations = [
						{
							type: "channel_conversation",
							id: "chc_" + "2".repeat(48),
							channel_id: id,
							kind: "direct",
							session_id: "ses_first",
							last_activity_at: at,
						},
					]
					await text("Connected — first message received")
					await click("Channels")
					await text("Finish setup at the vendor")
				}),
			apiKey,
		)
	},
)
