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
													evaluate<boolean>(`[...document.querySelectorAll('[aria-label="Session activity and settings"] dt')].some(term =>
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
										await click("Reuse workspace", "a")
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
