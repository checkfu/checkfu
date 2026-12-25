import assert from "node:assert/strict"
import { expect, it } from "vitest"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

const apiKey = "ck_agent_channel_fixture"
const token = "xoxb-agent-channel-fixture"
const signingSecret = "agent-channel-signing-secret"
const at = "2026-12-14T00:00:00Z"
const agent = "agt_channel"
const id = "inc_" + "7".repeat(24)
const receiver = `https://api.test/v1/incoming/${id}`
const manifest = `{"display_information":{"name":"Inbox"},"settings":{"event_subscriptions":{"request_url":"${receiver}"}}}`
const createUrl = "https://api.slack.com/apps?new_app=1"
const expiry =
	"Finish the channel with its credential and signing secret by 2026-12-15T00:00:00.000Z, or it is deleted."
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
		create_without_credential: true,
		actions: true,
		typing: true,
		pairing_codes: true,
		steps: ["Request URL: {events_url}"],
	},
}
const target = { id, type: "slack", agent_id: agent, environment_id: "env_channel" }
const manualChannel = {
	...target,
	agent_updates: "follow",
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
const pendingChannel = {
	...target,
	path: `/v1/incoming/${id}`,
	receiver_url: receiver,
	registration: { status: "pending", detail: expiry },
	setup: {
		steps: ["Create the app from setup.manifest."],
		values: { receiver_url: receiver },
		manifest: { format: "json", body: manifest, create_url: createUrl },
	},
}

/**
 * Drives the dashboard against a fake API from an agent's page to the first message.
 * `existing` connects an app that already exists; `pending` creates the channel first and
 * finishes it on its page with the app's token and signing secret.
 */
const journey = async (flow: "existing" | "pending") => {
	assert.ok(chrome, "Set CHROME_PATH to run the agent channel journey.")
	let channels: ReadonlyArray<object> = []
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
						const credential = { vault_id: "vlt_new", credential_id: "vcr_slack" }
						expect(await request.json()).toEqual(
							flow === "existing"
								? {
										type: "slack",
										agent_id: agent,
										environment_id: "env_channel",
										credential,
										application_id: "A0123",
										signing_secret: signingSecret,
									}
								: { type: "slack", agent_id: agent, environment_id: "env_channel" },
						)
						channels = [flow === "existing" ? manualChannel : pendingChannel]
						return Response.json(channels[0], { status: 201 })
					}
					return Response.json({ data: channels, next_page: null })
				case `/v1/inbound_channels/${id}`:
					if (request.method === "POST") {
						expect(flow).toBe("pending")
						expect(await request.json()).toEqual({
							credential: { vault_id: "vlt_new", credential_id: "vcr_slack" },
							signing_secret: signingSecret,
						})
						channels = [manualChannel]
					}
					return Response.json(channels[0])
				case `/v1/inbound_channels/${id}/conversations`:
					expect(channels[0]).toBe(manualChannel)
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
				const href = (label: string) =>
					evaluate<string>(
						`[...document.querySelectorAll("a")].find(a => a.textContent === ${JSON.stringify(label)})?.href`,
					)
				await click("Sign in")
				await click("Channels")
				await text("This agent is not on any channel yet.")
				await click("Add channel")
				await click("Add Slack channel")
				await text("Add Slack channel")
				if (flow === "existing") {
					await click("I already have an app")
					await field("channel-token", token)
					await field("channel-application_id", "A0123")
					await field("channel-signing_secret", signingSecret)
					await click("Connect")
				} else {
					await click("Create Slack app")
					await text("Set up the Slack app")
					await text(expiry)
					expect(await href("Create the app in Slack")).toBe(createUrl)
					await text("Install it to your workspace")
					await field("finish-token", token)
					await field("finish-signing_secret", signingSecret)
					await click("Finish")
				}
				await text("Still to do at Slack")
				await text(`Enter this address as the Request URL: ${receiver}`)
				expect(await href("Open in Slack")).toBe(createUrl)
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
				await text("Last message")
				await text("Connected")
			}),
		apiKey,
	)
}

it.skipIf(!required && !chrome)(
	"puts an agent on a Slack app that exists from its page, shows what is left at Slack and sees the first message",
	{ timeout: 90_000, tags: ["acceptance"] },
	() => journey("existing"),
)

it.skipIf(!required && !chrome)(
	"creates a Slack channel before its app, finishes it on its page and sees the first message",
	{ timeout: 90_000, tags: ["acceptance"] },
	() => journey("pending"),
)
