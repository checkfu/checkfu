import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect } from "effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { expect, it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import {
	makeAssistantReply,
	makePiDurableTestLayer,
	TEST_API_KEY,
	TEST_RUNTIME,
} from "../../api/test/helpers/ApiHarness.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"edits workspace policies across harnesses and approves the exact Automation tool call",
	{ tags: ["acceptance"], timeout: 120_000 },
	async () => {
		assert.ok(chrome)
		const runs: Array<string> = []
		const reply = "The visitor list was saved."
		const world = makePiDurableTestLayer(
			async (model, context) => {
				const next = makeAssistantReply(model, null, reply, 8, 3)
				return context.messages.some(({ role }) => role === "toolResult")
					? next
					: {
							...next,
							stopReason: "toolUse",
							content: [
								{ type: "toolCall", id: "save-visitor-list", name: "write", arguments: {} },
							],
						}
			},
			{
				mcpTools: [],
				builtinTools: {
					name: "workspace",
					tools: ["write", "bash"].map((name) => ({
						name,
						description: `The ${name} workspace tool.`,
						parameters: { type: "object", properties: {} },
						replay: "safe" as const,
						execute: async () => {
							runs.push(name)
							return { output: [{ type: "text" as const, text: "Visitor list receipt" }] }
						},
					})),
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const api = yield* makeApiHandler
					const run = Effect.runPromiseWith(yield* Effect.context<never>())
					yield* Effect.promise(async () => {
						const apiFetch: typeof fetch = (input, init) =>
							run(
								api.fetch.pipe(
									Effect.provideService(
										HttpServerRequest.HttpServerRequest,
										HttpServerRequest.fromWeb(new Request(input, init)),
									),
									Effect.provideService(RuntimeContext, TEST_RUNTIME),
									Effect.map(HttpServerResponse.toWeb),
								),
							)
						const client = new Checkfu({
							dangerouslyAllowBrowser: true,
							baseURL: "https://api.test",
							apiKey: TEST_API_KEY,
							fetch: apiFetch,
						})
						try {
							const policy = {
								type: "agent_toolset",
								configs: [{ name: "bash", enabled: false }],
							} as const
							const agent = await client.agents.create({
								name: "Visitor desk",
								model: "gpt-4o-mini",
								tools: [policy],
							})
							const environment = await client.environments.create({ name: "Visitor workspace" })
							await withDashboard(
								apiFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { send, evaluate } = browser
										const { click, fill, choose, text, link } = connectionControls(browser)
										const agentUrl = `${origin}/agents/${agent.id}`
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: false,
										})
										await send("Page.navigate", { url: agentUrl })
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("Sign in")
										await click("Edit")
										await fill("#agent-name", "Visitor desk operator")
										await click("Workspace tools", "summary")
										await choose("workspace-tool-choice", "bash")
										await until(
											() =>
												evaluate<boolean>(
													`document.getElementById('workspace-tool-bash-availability')?.value === 'disabled'`,
												),
											"the existing shell restriction in the form",
										)
										await choose("workspace-default-availability", "disabled")
										await choose("workspace-tool-choice", "write")
										await choose("workspace-tool-write-availability", "enabled")
										await choose("workspace-tool-write-approval", "always_ask")
										await choose("workspace-tool-choice", "web_screenshot")
										await choose("workspace-tool-web_screenshot-availability", "enabled")
										await choose("workspace-tool-web_screenshot-approval", "always_ask")
										const toggleReplies = () =>
											evaluate("document.getElementById('agent-replies-only').click()")
										await toggleReplies()
										await text("Reset workspace tools or turn off Replies only before saving.")
										expect(
											await evaluate<boolean>(
												`[...document.querySelectorAll('button')].find(button => button.textContent === 'Save new version')?.disabled`,
											),
										).toBe(true)
										await toggleReplies()
										await click("Save new version")
										const saved = await until(async () => {
											const latest = await client.agents.retrieve(agent.id)
											return latest.version === agent.version + 1 ? latest : undefined
										}, "the committed Agent version")
										expect(saved).toMatchObject({
											name: "Visitor desk operator",
											tools: [
												{
													type: "agent_toolset",
													default_config: { enabled: false },
													configs: [
														{ name: "bash", enabled: false },
														{
															name: "write",
															enabled: true,
															permission_policy: { type: "always_ask" },
														},
														{
															name: "web_screenshot",
															enabled: true,
															permission_policy: { type: "always_ask" },
														},
													],
												},
											],
										})
										expect(
											(await client.agents.retrieve(agent.id, { version: agent.version })).tools,
										).toEqual([policy])

										await text(saved.name)
										await click("Menu")
										await click("Automations", "a")
										await click("New automation", "a")
										await fill("#automation-name", "Publish the visitor list")
										await fill("#automation-message", "Save the visitor list.")
										await choose("workspace-agent", saved.id)
										await choose("workspace-environment", environment.id)
										await click("Resources and credentials")
										expect(
											await until(
												() =>
													evaluate<string | undefined>(
														`document.querySelector('#automation-approvals')?.value`,
													),
												"the Automation approval control",
											),
										).toBe("refuse")
										expect(
											await evaluate<string>(
												`document.querySelector('#automation-context').innerText`,
											),
										).toContain("Use Review tool request in the run to allow or deny a call.")
										await choose("automation-approvals", "wait")
										await click("Create automation")
										const automationId = await until(
											() =>
												evaluate<string | undefined>(
													String.raw`location.pathname.match(/^\/automations\/(auto_[^/]+)$/u)?.[1]`,
												),
											"the saved Automation",
										)
										const automation = await client.automations.retrieve(automationId)
										expect(automation).toMatchObject({
											name: "Publish the visitor list",
											agent: { id: saved.id, version: saved.version },
											environment_id: environment.id,
											approvals: "wait",
											initial_events: [
												{
													type: "user.message",
													content: [{ type: "text", text: "Save the visitor list." }],
												},
											],
										})
										await click("Run now")
										const run = await until(async () => {
											const [item] = (await client.automations.runs.list(automation.id)).data
											return item?.session_id && item.first_turn?.status === "requires_action"
												? item
												: undefined
										}, "the exact manual run needs an approval")
										const sessionId = run.session_id
										assert.ok(sessionId)
										expect(world.requests[0]?.builtins).toEqual({
											default: { enabled: false },
											tools: {
												bash: { enabled: false },
												write: { enabled: true, policy: "always_ask" },
												web_screenshot: { enabled: true, policy: "always_ask" },
											},
										})
										expect(runs).toEqual([])
										const pending = await until(
											async () =>
												(await client.sessions.events.list(sessionId)).data.find(
													(event) => event.type === "agent.mcp_tool_use",
												),
											"the saved approval request",
										)
										expect(pending).toMatchObject({
											name: "write",
											mcp_server_name: "builtin",
											evaluated_permission: "ask",
										})
										await click(`Run #${run.run}`, "a")
										const review = new URL(await link("Review tool request"))
										expect(review.pathname).toBe(`/sessions/${sessionId}`)
										expect(review.searchParams.get("review")).toBe(pending.tool_use_id)
										await click("Review tool request", "a")
										await text("The agent wants to run this call.")
										await text("in the workspace")
										await click("Allow")
										await text(reply)
										expect(runs).toEqual(["write"])
										expect(world.requests).toHaveLength(1)
										await until(async () => {
											const settled = await client.automations.runs.retrieve(automation.id, run.run)
											return (
												settled.session_id === sessionId &&
												settled.first_turn?.status === "completed"
											)
										}, "the exact manual Automation run completes after approval")
										await send("Page.navigate", { url: agentUrl })
										await click("Edit")
										await click("Workspace tools", "summary")
										await click("Reset workspace tools")
										await click("Save new version")
										await until(async () => {
											const latest = await client.agents.retrieve(agent.id)
											return latest.version === saved.version + 1 && latest.tools.length === 0
										}, "the reset Agent version")
										expect(
											(await client.agents.retrieve(agent.id, { version: saved.version })).tools,
										).toEqual(saved.tools)

										const managed = await client.agents.create({
											name: "Managed visitor desk",
											harness: "pi",
											model: "anthropic/claude-sonnet-5-5",
										})
										await send("Page.navigate", { url: `${origin}/agents/${managed.id}` })
										await click("Edit")
										await click("Workspace tools", "summary")
										await choose("workspace-tool-choice", "write")
										await choose("workspace-tool-write-approval", "always_ask")
										await click("Save new version")
										const updated = await until(async () => {
											const latest = await client.agents.retrieve(managed.id)
											return latest.version === managed.version + 1 ? latest : undefined
										}, "the committed workspace tool policy")
										expect(updated).toMatchObject({
											harness: "pi",
											tools: [
												{
													type: "agent_toolset",
													configs: [{ name: "write", permission_policy: { type: "always_ask" } }],
												},
											],
										})
									}),
								TEST_API_KEY,
							)
						} finally {
							await client.close()
						}
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)
