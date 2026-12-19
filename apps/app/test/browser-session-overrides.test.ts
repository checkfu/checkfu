import assert from "node:assert/strict"
import { Checkfu, secret } from "@checkfu/sdk"
import { CredentialId } from "@checkfu/sdk/Schemas"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { Effect } from "effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { expect, it } from "vitest"
import { makeApiHandler } from "../../api/src/Http/Router.ts"
import { IsSupportedAgentModel } from "../../api/src/Http/AgentsHandlers.ts"
import {
	makeTestServer,
	TEST_API_KEY as MCP_TEST_API_KEY,
} from "../../mcp/test/helpers/McpHarness.ts"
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
	"customizes an Agent for one Session and verifies the effective settings after start",
	{ tags: ["acceptance"], timeout: 120_000 },
	async () => {
		assert.ok(chrome)
		const reply = "The visitor guide is ready."
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, reply, 4, 2),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const api = yield* makeApiHandler
					const runWithApi = Effect.runPromiseWith(yield* Effect.context<never>())
					yield* Effect.promise(async () => {
						const apiFetch: typeof fetch = (input, init) =>
							runWithApi(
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
							const original = {
								model: { id: "gpt-4o-mini", effort: "high" },
								system: "Use the museum style guide.",
							} as const
							const agent = await client.agents.create({ name: "Visitor guide", ...original })
							const environment = await client.environments.create({ name: "Visitor desk" })
							const overrides = {
								model: { id: "claude-sonnet-5-5" },
								effort: "low",
								system: "Answer in one sentence.",
							} as const
							await withDashboard(
								apiFetch,
								(origin) =>
									withChrome(chrome, async (browser) => {
										const { evaluate, send } = browser
										const { click, choose, fill, text } = connectionControls(browser)
										const newSession = `${origin}/sessions/new`
										const customize = () => click("Session options", "summary")
										const summary = (label: string, value: string) =>
											until(
												() =>
													evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Session summary"] dt')].some(term =>
											term.textContent.trim() === ${JSON.stringify(label)} && term.nextElementSibling?.textContent.trim() === ${JSON.stringify(value)})`),
												`the Session summary ${label} ${value}`,
											)
										const currentSession = async () => {
											const id = await until(
												() =>
													evaluate<string | null>(
														`location.pathname.match(/^\\/sessions\\/(sess_[^/]+)$/)?.[1] ?? null`,
													),
												"the saved Session URL",
											)
											return client.sessions.retrieve(id)
										}
										await send("Emulation.setDeviceMetricsOverride", {
											width: 390,
											height: 844,
											deviceScaleFactor: 1,
											mobile: false,
										})
										await send("Page.navigate", { url: newSession })
										await enterDashboardKey(browser, TEST_API_KEY)
										await click("Sign in")
										await fill("#session-task", "Prepare a short visitor guide.")
										await customize()
										await fill("#session-override-model", "unavailable-test-model")
										await choose("session-override-effort", overrides.effort)
										await choose("session-override-instructions-mode", "replace")
										await text("Enter instructions or choose No instructions.")
										await fill("#session-override-instructions", overrides.system)
										await click("Start session")
										await text('does not support model "unavailable-test-model"')
										expect((await client.sessions.list()).data).toEqual([])
										expect(world.requests).toEqual([])
										await fill("#session-override-model", overrides.model.id)
										await click("Start session")
										await text(reply)
										const saved = await currentSession()
										expect(saved).toMatchObject({
											agent: { id: agent.id, version: agent.version, ...original },
											environment_id: environment.id,
											overrides,
										})
										expect(world.requests).toMatchObject([
											{
												modelId: overrides.model.id,
												effort: overrides.effort,
												system: overrides.system,
											},
										])
										await summary("Model", overrides.model.id)
										await click("Session details")
										await click("Session instructions", "summary")
										await text(overrides.system)
										await click("Copy setup", "a")
										await text(
											": its agent, environment and resources. Its files are not copied; to keep them, fork that session with checkfu sessions fork.",
										)
										await text("This draft uses the saved Agent settings.")
										await customize()
										await until(
											() =>
												evaluate<boolean>(`document.getElementById('session-override-model')?.value === '' &&
												document.getElementById('session-override-instructions-mode')?.value === 'inherit'`),
											"the fresh Agent settings in the reused workspace",
										)
										await send("Page.navigate", { url: `${origin}/sessions/${saved.id}` })
										await click("Schedule this session", "a")
										await text(`The source session uses Pi with ${overrides.model.id}.`)
										await text(
											`Scheduled runs use agent v${agent.version} with Pi and ${original.model.id}.`,
										)
										await text(
											"Scheduled runs use the Agent’s saved instructions and reasoning effort.",
										)
										await send("Page.navigate", { url: newSession })
										await customize()
										await choose("session-override-instructions-mode", "omit")
										await fill("#session-task", "Prepare an accessible visitor guide.")
										await click("Start session")
										await text(reply)
										const second = await currentSession()
										expect(second.id).not.toBe(saved.id)
										expect(second.overrides).toEqual({ system: null })
										expect(world.requests).toMatchObject([
											{
												modelId: overrides.model.id,
												effort: overrides.effort,
												system: overrides.system,
											},
											{ modelId: original.model.id, effort: original.model.effort, system: null },
										])
										await summary("Model", original.model.id)
										await click("Session details")
										await until(
											() =>
												evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Session details"] dt')].some(term =>
												term.textContent.trim() === 'Session instructions' && term.nextElementSibling?.textContent.trim() === 'None')`),
											"the recorded choice to run without instructions",
										)
										await click("Schedule this session", "a")
										await text(
											"Scheduled runs use the Agent’s saved instructions and reasoning effort.",
										)
										expect(await client.agents.retrieve(agent.id)).toMatchObject({
											version: agent.version,
											...original,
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

it.skipIf(!required && !chrome)(
	"reuses only connections matching the pinned Agent when creating a Session or Automation",
	{ tags: ["acceptance"], timeout: 90_000 },
	async () => {
		assert.ok(chrome)
		const model = "reading-room-fixture"
		const server = (name: string, url: string) => ({ type: "url" as const, name, url })
		const catalog = server("catalog", "https://catalog.example.test/mcp")
		const sessionCatalog = server("catalog", "https://reading.example.test/mcp")
		const notes = server("notes", "https://notes.example.test/mcp")
		await Effect.runPromise(
			Effect.gen(function* () {
				const { apiFetch } = yield* makeTestServer.pipe(
					Effect.provideService(IsSupportedAgentModel, (id) => id === model),
				)
				yield* Effect.promise(async () => {
					const owner = new Checkfu({
						dangerouslyAllowBrowser: true,
						baseURL: "https://api.test",
						apiKey: MCP_TEST_API_KEY,
						fetch: apiFetch,
					})
					try {
						const agent = await owner.agents.create({
							name: "Reading room assistant",
							model,
							mcp_servers: [catalog, notes],
						})
						const env = await owner.environments.create({ name: "Reading room" })
						const vault = await owner.vaults.create({ display_name: "Reading room access" })
						const bind = async ({ name, url }: typeof catalog) => {
							const saved = await owner.vaults.credentials.create(vault.id, {
								display_name: name,
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [url] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
									token: secret("test-reading-account-" + name),
								},
							})
							return { mcp_server_name: name, credential_id: CredentialId.make(saved.id) }
						}
						const scoped = await bind(sessionCatalog)
						const shared = await bind(notes)
						const prompt = "List the unread titles."
						const source = await owner.sessions.create({
							title: "Reading room review",
							agent: {
								type: "agent",
								id: agent.id,
								version: 1,
								overrides: { mcp_servers: [sessionCatalog, notes] },
							},
							environment_id: env.id,
							initial_events: [{ type: "user.message", content: [{ type: "text", text: prompt }] }],
							mcp_server_credentials: [scoped, shared],
						})
						expect(source.mcp_server_credentials).toMatchObject([
							{ ...scoped, vault_id: vault.id },
							{ ...shared, vault_id: vault.id },
						])
						await owner.agents.update(agent.id, { version: 1, mcp_servers: [catalog] })
						await withDashboard(
							apiFetch,
							(origin) =>
								withChrome(chrome, async (browser) => {
									const { send, evaluate } = browser
									const { click, text } = connectionControls(browser)
									const url = origin + "/sessions/" + source.id
									await send("Page.navigate", { url })
									await enterDashboardKey(browser, MCP_TEST_API_KEY)
									await click("Sign in")
									await click("Copy setup", "a")
									await click("Start session")
									const reused = await until(
										() =>
											evaluate<string | null>(
												'location.pathname.startsWith("/sessions/sess_") ? location.pathname.split("/").at(-1) : null',
											),
										"the Session created from the source workspace",
									)
									expect(reused).not.toBe(source.id)
									expect(await owner.sessions.retrieve(reused)).toMatchObject({
										agent: { id: agent.id, version: 1 },
										mcp_server_credentials: [{ ...shared, vault_id: vault.id }],
									})

									await send("Page.navigate", { url })
									await click("Schedule this session", "a")
									await text("The saved Agent’s tools and connections apply to this draft.")
									await click("Create automation")
									const scheduled = await until(
										() =>
											evaluate<string | null>(
												'location.pathname.startsWith("/automations/auto_") ? location.pathname.split("/").at(-1) : null',
											),
										"the Automation saved from the source Session",
									)
									expect(await owner.automations.retrieve(scheduled)).toMatchObject({
										agent: { id: agent.id, version: 1 },
										mcp_server_credentials: [shared],
										initial_events: [{ content: [{ text: prompt }] }],
									})
									expect((await owner.sessions.retrieve(source.id)).mcp_server_credentials).toEqual(
										source.mcp_server_credentials,
									)
								}),
							MCP_TEST_API_KEY,
						)
					} finally {
						await owner.close()
					}
				})
			}).pipe(Effect.scoped),
		)
	},
)
