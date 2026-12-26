import { runOfWorkflowMessage } from "@checkfu/domain/Automation"
import { SessionId } from "@checkfu/domain/Session"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import type * as Schema from "effect/Schema"
import { expect, it, vi } from "vitest"
import { FileExpiredDriver } from "../src/Files/FileObjects.do.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import type { ResourceEvents } from "../src/ResourceEvents.ts"
import { fileDrivers } from "../src/RuntimeDrivers.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

const OUTPUTS = "/mnt/session/outputs"
const end = { type: "end", result: "{{trigger.body.automation_id}}" }
const write = {
	type: "file",
	action: "write",
	name: "copy.txt",
	mime_type: "text/plain",
	content: "copy",
	then: { out: "end", error: null },
}
const agentStep = { type: "agent", then: { done: "end", needs_action: null, error: null } }

type Harness = ReturnType<typeof makePiDurableTestLayer>
interface World {
	readonly harness: Harness
	readonly setBeforeReply: (run: (text: string) => Promise<void>) => void
	readonly call: <A = { readonly id: string }>(
		method: string,
		path: string,
		body?: Schema.JsonObject,
	) => Effect.Effect<A, never, RuntimeContext>
	readonly automation: (
		name: string,
		event: string,
		first: Schema.JsonObject,
		agent?: string,
	) => Effect.Effect<string, never, RuntimeContext>
	/** A person's Session, and its first turn, which saves one file. */
	readonly session: Effect.Effect<string, never, RuntimeContext>
	readonly turn: (session: string, turn: number) => Effect.Effect<void, never, RuntimeContext>
	/** The producer each run was started by, once no run is left to start or finish. */
	readonly producers: (
		automation: string,
	) => Effect.Effect<ReadonlyArray<string | null>, never, RuntimeContext>
}

/** Every turn of every Session saves one new file. */
const inWorld = async (
	body: (
		world: World,
	) => Effect.Effect<void, never, RuntimeContext | Layer.Success<Harness["layer"]>>,
) => {
	let beforeReply = (_text: string) => Promise.resolve()
	const harness = makePiDurableTestLayer(async (model, context) => {
		await beforeReply(JSON.stringify(context.messages.findLast(({ role }) => role === "user")))
		return makeAssistantReply(model, null, "ok", 1, 1)
	})
	harness.setBeforeOutputsList((sessionId) => {
		const turns = harness.savedTurns.filter((saved) => saved.startsWith(`${sessionId}:`)).length
		harness.workspaceFiles(sessionId).set(`${OUTPUTS}/report-${turns}.txt`, "report")
	})
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				let keys = 0
				const call: World["call"] = <A>(
					method: string,
					path: string,
					payload?: Schema.JsonObject,
				) =>
					Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method,
							path,
							headers: {
								...AUTH_HEADERS,
								...(method === "POST" ? { "idempotency-key": `saved-files-${++keys}` } : {}),
							},
							...(payload === undefined ? {} : { body: payload }),
						})
						const text = yield* Effect.promise(() => response.text())
						expect(response.status, `${method} ${path}: ${text}`).toBeLessThan(300)
						return JSON.parse(text) as A
					})
				const agent = yield* call("POST", "/v1/agents", { name: "Reporter", model: "gpt-4o-mini" })
				const environment = yield* call("POST", "/v1/environments", { name: "Cloud" })
				const turn: World["turn"] = (session, number) =>
					Effect.gen(function* () {
						yield* call("POST", `/v1/sessions/${session}/events`, {
							events: [
								{ type: "user.message", content: [{ type: "text", text: "Write the report." }] },
							],
						})
						// The turn's file can start an Automation that writes to the Session again at once.
						yield* waitForSession(
							fetch,
							session,
							(current) =>
								current.turn > number || (current.turn === number && current.status === "idle"),
							`turn ${number} did not settle`,
						)
						while (!harness.savedTurns.includes(`${session}:${number}`)) {
							yield* Effect.sleep("5 millis")
						}
					})
				yield* body({
					harness,
					setBeforeReply: (run) => {
						beforeReply = run
					},
					call,
					turn,
					automation: (name, event, first, agentId = agent.id) =>
						Effect.map(
							call("POST", "/v1/automations", {
								name,
								agent: agentId,
								environment_id: environment.id,
								initial_events: [
									{ type: "user.message", content: [{ type: "text", text: "Write the report." }] },
								],
								platform_triggers: [{ event }],
								start: "first",
								nodes: first["type"] === "end" ? { first } : { first, end },
							}),
							({ id }) => id,
						),
					session: Effect.map(
						call("POST", "/v1/sessions", { agent: agent.id, environment_id: environment.id }),
						({ id }) => id,
					),
					producers: (automation) =>
						Effect.gen(function* () {
							const read = Effect.map(
								call<{
									readonly data: ReadonlyArray<{
										readonly status: string
										readonly result: string | null
									}>
								}>("GET", `/v1/automations/${automation}/runs`),
								({ data }) => data,
							)
							let settled = 0
							let seen = 0
							yield* Effect.repeat(
								Effect.tap(read, (runs) =>
									Effect.sync(() => {
										const quiet =
											runs.length === seen && runs.every(({ status }) => status === "succeeded")
										settled = quiet ? settled + 1 : 0
										seen = runs.length
									}),
								),
								{ until: () => settled === 10, schedule: Schedule.spaced("50 millis"), times: 200 },
							)
							const runs = yield* read
							expect(runs.every(({ status }) => status === "succeeded")).toBe(true)
							return runs.map(({ result }) => (result === "" ? null : result))
						}),
				})
			}).pipe(Effect.scoped, Effect.provide(harness.layer)),
		)
	} finally {
		await harness.closeAll()
	}
}

it("starts an Automation once for an output that is saved twice", { timeout: 30_000 }, () =>
	inWorld(({ harness, automation, session, turn, producers }) =>
		Effect.gen(function* () {
			const observer = yield* automation("Observer", "file.created", end)
			const id = yield* session
			yield* turn(id, 1)
			yield* harness.saveOutputs({ session_id: SessionId.make(id), turn: 1 })
			expect(yield* producers(observer)).toHaveLength(1)
			yield* turn(id, 2)
			expect(yield* producers(observer)).toHaveLength(2)
		}),
	),
)

it(
	"does not start an Automation from its own output, directly or over a second one",
	{
		timeout: 60_000,
	},
	() =>
		inWorld(({ automation, session, turn, producers }) =>
			Effect.gen(function* () {
				const alone = yield* automation("Alone", "file.created", agentStep)
				const id = yield* session
				yield* turn(id, 1)
				expect(yield* producers(alone)).toHaveLength(1)
				const second = yield* automation("Second", "file.created", agentStep)
				yield* turn(id, 2)
				// The person's file starts both, and each one's file starts the other once.
				expect(yield* producers(alone)).toHaveLength(3)
				const started = yield* producers(second)
				expect(started).toHaveLength(2)
				expect(started).toContain(alone)
			}),
		),
)

it(
	"does not start an Automation from the file of a Session that its step wrote to",
	{
		timeout: 30_000,
	},
	() =>
		inWorld(({ harness, automation, session, turn, producers }) =>
			Effect.gen(function* () {
				const id = yield* session
				const sender = yield* automation("Sender", "file.created", {
					type: "message",
					session_id: id,
					text: "Write another report.",
					then: { out: "end", error: null },
				})
				const observer = yield* automation("Observer", "file.created", end)
				yield* turn(id, 1)
				while (!harness.savedTurns.includes(`${id}:2`)) {
					yield* Effect.sleep("5 millis")
				}
				expect(yield* producers(sender)).toHaveLength(1)
				expect(yield* producers(observer)).toContain(sender)
				// A person's next message is work of its own again.
				yield* turn(id, 3)
				while (!harness.savedTurns.includes(`${id}:4`)) {
					yield* Effect.sleep("5 millis")
				}
				expect(yield* producers(sender)).toHaveLength(2)
			}),
		),
)

it(
	"does not start an Automation from the file of its Session's subagent",
	{ timeout: 30_000 },
	() =>
		inWorld(({ setBeforeReply, harness, automation, session, turn, producers, call }) =>
			Effect.gen(function* () {
				const parentAgent = yield* call("POST", "/v1/agents", {
					name: "Lead",
					model: "gpt-4o-mini",
					subagents: { max_concurrent: 1 },
				})
				const alone = yield* automation("Alone", "file.created", agentStep, parentAgent.id)
				const replying = Promise.withResolvers<void>()
				const released = Promise.withResolvers<void>()
				let replies = 0
				// The reply after the person's is the Automation's own, which waits for its subagent.
				setBeforeReply(() => {
					replies += 1
					if (replies !== 2) {
						return Promise.resolve()
					}
					replying.resolve()
					return released.promise
				})
				yield* turn(yield* session, 1)
				yield* Effect.promise(() => replying.promise)
				const started = yield* sessionSubagent(
					`sess_${alone}_1_first`,
					1,
					0,
					JSON.stringify({ op: "start", task: "Write a report." }),
				)
				const child = started.subagent_session_id
				expect(child, JSON.stringify(started)).toBeDefined()
				while (!harness.savedTurns.includes(`${child}:1`)) {
					yield* Effect.sleep("5 millis")
				}
				released.resolve()
				expect(
					(yield* (yield* SessionClient).forSession(child ?? "").getSessionOutputs(1))?.saved_json,
				).toContain("report-0.txt")
				expect(yield* producers(alone)).toHaveLength(1)
			}),
		),
)

it(
	"keeps a subagent on the turn that started it when a person writes to its parent",
	{
		timeout: 30_000,
	},
	() =>
		inWorld(({ setBeforeReply, harness, automation, turn, producers, call }) =>
			Effect.gen(function* () {
				const lead = yield* call("POST", "/v1/agents", {
					name: "Lead",
					model: "gpt-4o-mini",
					subagents: { max_concurrent: 1 },
				})
				const environment = yield* call("POST", "/v1/environments", { name: "Lead" })
				const { id } = yield* call("POST", "/v1/sessions", {
					agent: lead.id,
					environment_id: environment.id,
				})
				const sender = yield* automation("Sender", "file.created", {
					type: "message",
					session_id: id,
					text: "Start a helper.",
					then: { out: "end", error: null },
				})
				const starting = Promise.withResolvers<void>()
				const started = Promise.withResolvers<void>()
				const helped = Promise.withResolvers<void>()
				let starts = 0
				setBeforeReply((text) => {
					if (text.includes("Help slowly.")) {
						return helped.promise
					}
					if (!text.includes("Start a helper.") || ++starts > 1) {
						return Promise.resolve()
					}
					starting.resolve()
					return started.promise
				})
				const saved = (session: string, number: number) =>
					Effect.gen(function* () {
						while (!harness.savedTurns.includes(`${session}:${number}`)) {
							yield* Effect.sleep("5 millis")
						}
					})
				yield* turn(id, 1)
				yield* Effect.promise(() => starting.promise)
				const helper = yield* sessionSubagent(
					id,
					2,
					0,
					JSON.stringify({ op: "start", task: "Help slowly." }),
				)
				const child = helper.subagent_session_id ?? ""
				expect(child, JSON.stringify(helper)).not.toBe("")
				started.resolve()
				yield* saved(id, 2)
				yield* turn(id, 3)
				yield* saved(id, 4)
				const before = yield* producers(sender)
				helped.resolve()
				yield* saved(child, 1)
				expect(yield* producers(sender)).toEqual(before)
			}),
		),
)

it(
	"starts nothing for the file of a turn whose workflow message it cannot read",
	{
		timeout: 30_000,
	},
	() =>
		inWorld(({ harness, automation, session, producers }) =>
			Effect.gen(function* () {
				const observer = yield* automation("Observer", "file.created", end)
				const id = yield* session
				const sent = yield* (yield* SessionRunner).sendUserMessage({
					session_id: SessionId.make(id),
					workspace_id: DEFAULT_WORKSPACE_ID,
					text: "Write the report.",
					event_id: "workflow-later/arun_auto_0a1b_12",
				})
				expect(sent.status).toBe("ok")
				while (!harness.savedTurns.includes(`${id}:1`)) {
					yield* Effect.sleep("5 millis")
				}
				expect(yield* producers(observer)).toEqual([])
			}),
		),
)

it("starts nothing for a file saved while the workspace is paused", { timeout: 30_000 }, () =>
	inWorld(({ harness, automation, session, call, producers, turn }) =>
		Effect.gen(function* () {
			const observer = yield* automation("Observer", "file.created", end)
			const id = yield* session
			const saving = Promise.withResolvers<void>()
			const paused = Promise.withResolvers<void>()
			harness.setBeforeOutputsList(async (sessionId) => {
				harness.workspaceFiles(sessionId).set(`${OUTPUTS}/report.txt`, "report")
				saving.resolve()
				await paused.promise
			})
			const admission = (new_work: string) =>
				call("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, { admission: { new_work } })
			yield* Effect.all(
				[
					turn(id, 1),
					Effect.promise(() => saving.promise).pipe(
						Effect.andThen(admission("paused")),
						Effect.tap(() => Effect.sync(() => paused.resolve())),
					),
				],
				{ concurrency: "unbounded" },
			)
			expect(yield* producers(observer)).toEqual([])
			yield* admission("allowed")
			expect(yield* producers(observer)).toEqual([])
		}),
	),
)

it(
	"starts an Automation once for the memory store an Agent gets, and not from its own Session",
	{
		timeout: 30_000,
	},
	() =>
		inWorld(({ automation, call, producers }) =>
			Effect.gen(function* () {
				const noted = (name: string) =>
					Effect.map(
						call("POST", "/v1/agents", {
							name,
							model: "gpt-4o-mini",
							memory_stores: [{ type: "default" }],
						}),
						({ id }) => id,
					)
				const observer = yield* automation("Observer", "memory_store.created", end)
				const opener = yield* automation(
					"Opener",
					"memory_store.created",
					agentStep,
					yield* noted("Keeper"),
				)
				yield* call("POST", "/v1/memory_stores", { name: "Notes" })
				expect(yield* producers(opener)).toHaveLength(1)
				const started = yield* producers(observer)
				expect(started).toHaveLength(2)
				expect(started).toContain(opener)
			}),
		),
)

it("reads the run of a workflow's message from the message's id", () => {
	expect(runOfWorkflowMessage("workflow-message/arun_auto_0a1b_12/notify_2")).toBe(
		"arun_auto_0a1b_12",
	)
	expect(runOfWorkflowMessage("workflow-message/sess_auto_0a1b_12_3_notify")).toBe(
		"arun_auto_0a1b_12",
	)
	expect(runOfWorkflowMessage("workflow-message/sess_auto_0a1b_12")).toBe("arun_auto_0a1b_12")
	expect(runOfWorkflowMessage("workflow-message/sess_wfbranch_0a1b_first")).toBe("wfbranch_0a1b")
	expect(runOfWorkflowMessage("workflow-message/wfbranch_0a1b/notify")).toBe("wfbranch_0a1b")
	expect(runOfWorkflowMessage("workflow-revision/arun_auto_0a1b_12/check_2/1")).toBe(
		"arun_auto_0a1b_12",
	)
	expect(runOfWorkflowMessage("workflow-revision/wfbranch_0a1b/check/1")).toBe("wfbranch_0a1b")
	expect(runOfWorkflowMessage("workflow-later/arun_auto_0a1b_12")).toBeUndefined()
	expect(runOfWorkflowMessage("evt_auto_0a1b_12")).toBeUndefined()
})

it(
	"starts another Automation once for a File or Artifact a step saves, and never its own",
	{
		timeout: 60_000,
	},
	() =>
		inWorld(({ automation, call, producers }) =>
			Effect.gen(function* () {
				const file = yield* call("POST", "/v1/artifacts", {
					name: "Report",
					files: [{ path: "a.txt", content: "one" }],
				})
				const save = {
					type: "artifact",
					action: "save",
					artifact_id: file.id,
					expected_version: "{{trigger.body.version}}",
					files: [{ path: "a.txt", content: "two" }],
					then: { out: "end", error: null, conflict: null },
				}
				const files = yield* automation("Files", "file.created", end)
				const versions = yield* automation("Versions", "artifact.version_added", end)
				const writer = yield* automation("Writer", "file.created", write)
				const saver = yield* automation("Saver", "artifact.version_added", save)
				const run = (id: string, body: Schema.JsonObject) =>
					call("POST", `/v1/automations/${id}/run_with_input`, { input: body })
				yield* run(writer, {})
				expect(yield* producers(files)).toEqual([writer])
				expect(yield* producers(writer)).toHaveLength(1)
				yield* run(saver, { version: 1 })
				expect(yield* producers(versions)).toEqual([saver])
				expect(yield* producers(saver)).toHaveLength(1)
			}),
		),
)

it("ends a chain of Automations that each write a File", { timeout: 60_000 }, () =>
	inWorld(({ automation, call, producers }) =>
		Effect.gen(function* () {
			const ids: Array<string> = []
			for (const name of ["A", "B", "C", "D", "E"]) {
				ids.push(yield* automation(name, "file.created", write))
			}
			const [first = "", second = "", ...rest] = ids
			const run = call("POST", `/v1/automations/${first}/run`)
			yield* Effect.forEach(rest, (id) => call("POST", `/v1/automations/${id}/pause`))
			yield* run
			// Two of them do not start each other back and forth.
			expect(yield* producers(second)).toEqual([first])
			expect(yield* producers(first)).toEqual([null])
			yield* Effect.forEach(rest, (id) => call("POST", `/v1/automations/${id}/unpause`))
			yield* run
			expect(yield* producers(first)).toEqual([null, null])
			const started = yield* Effect.forEach([second, ...rest], producers)
			// The first run above, then 4 runs that each start 3, that each start 2, which start none.
			expect(started.flat()).toHaveLength(1 + 4 + 4 * 3 + 4 * 3 * 2)
		}),
	),
)

it("ends a chain of Automations whose shared helper writes a File", { timeout: 60_000 }, () =>
	inWorld(({ automation, call, producers }) =>
		Effect.gen(function* () {
			const helper = yield* automation("Helper", "file.deleted", write)
			const step = { type: "run", automation_id: helper, then: { out: "end", error: null } }
			const first = yield* automation("First", "file.created", step)
			const second = yield* automation("Second", "file.created", step)
			yield* call("POST", `/v1/automations/${first}/run`)
			expect(yield* producers(second)).toEqual([helper])
			expect(yield* producers(first)).toEqual([null])
		}),
	),
)

it("starts an Automation for an expired File once, although handing it over failed first", () =>
	inWorld(({ harness, automation, call, producers }) =>
		Effect.gen(function* () {
			const services = yield* Effect.context<ResourceEvents>()
			const announce = yield* FileExpiredDriver.pipe(
				Effect.provide(fileDrivers(Effect.succeed(services))),
			)
			const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
			const { tenantClient } = harness
			const cleanup = yield* automation("Cleanup", "file.deleted", { type: "end", result: "" })
			const writer = yield* automation("Writer", "artifact.created", write)
			yield* call("POST", `/v1/automations/${writer}/run`)
			expect(yield* producers(writer)).toEqual([null])
			const { data } = yield* call<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				"GET",
				"/v1/files",
			)
			const id = data[0]?.id ?? ""
			const end = (yield* Clock.currentTimeMillis) + 1000
			tenantClient
				.dbFor(DEFAULT_WORKSPACE_ID)
				.prepare("UPDATE files_v2 SET expires_at = ? WHERE id = ?")
				.run(end, id)
			tenantClient.storeFor(DEFAULT_WORKSPACE_ID).queueOverdueFiles(end)
			const pass = (at: number) =>
				Effect.promise(() =>
					tenantClient.runAlarms(DEFAULT_WORKSPACE_ID, at, {
						purge: async () => undefined,
						announceExpired: (file) =>
							runPromise(announce(file.id, file.workspace_id, file.updated_at)),
					}),
				).pipe(Effect.map((jobs) => jobs.filter(({ kind }) => kind === "file_expiry").length))

			const down = vi
				.spyOn(tenantClient.storeFor(DEFAULT_WORKSPACE_ID), "platformPage")
				.mockImplementationOnce(() => {
					throw new Error("The workspace is unavailable.")
				})
			expect(yield* pass(end)).toBe(1)
			expect(down).toHaveBeenCalledTimes(1)
			expect(yield* producers(cleanup)).toEqual([])
			expect(yield* pass(end + 60_000)).toBe(0)
			expect(yield* producers(cleanup)).toEqual([null])
			expect(yield* pass(end + 120_000)).toBe(0)
			expect(yield* producers(cleanup)).toEqual([null])
		}),
	))
