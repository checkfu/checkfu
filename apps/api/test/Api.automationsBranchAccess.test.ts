import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import type { AutomationRunStep } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import { identity } from "effect/Function"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import type * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import type * as Scope from "effect/Scope"
import { makeApiHandler } from "../src/Http/Router.ts"
import { WorkflowOutputs } from "@checkfu/domain/Automation"
import { ObjectUpdating } from "../src/Placement.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import { parseRunPosition } from "../src/Workflow/AutomationRunRecords.ts"
import {
	AUTH_HEADERS,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	never,
	HttpServerRequest.HttpServerRequest | RuntimeContext
>
type Hosted = Layer.Success<ReturnType<typeof makePiDurableTestLayer>["layer"]>

interface RunBody {
	readonly id: string
	readonly status: string
	readonly steps?: ReadonlyArray<AutomationRunStep>
	readonly branch_steps?: {
		readonly branch_id: string
		readonly steps: ReadonlyArray<AutomationRunStep>
	}
	readonly branch_waits?: ReadonlyArray<{ readonly branch_id: string; readonly node: string }>
}

interface ErrorBody {
	readonly error: { readonly type: string; readonly message: string; readonly code?: string }
}

let createKeyCounter = 0

const makeClient = (apiFetch: ApiFetch) => {
	const req = <A>(
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = {},
	) =>
		Effect.gen(function* () {
			const keyed =
				method === "POST" && path === "/v1/automations" && !("idempotency-key" in headers)
					? { "idempotency-key": `branch-access-${++createKeyCounter}` }
					: {}
			const response = yield* sendRequest(apiFetch, {
				method,
				path,
				headers: { ...AUTH_HEADERS, ...keyed, ...headers },
				...(body === undefined ? {} : { body }),
			})
			return { status: response.status, body: (yield* Effect.promise(() => response.json())) as A }
		})
	return {
		get: <A>(path: string, headers?: Record<string, string>) =>
			req<A>("GET", path, undefined, headers),
		post: <A>(path: string, body?: unknown, headers?: Record<string, string>) =>
			req<A>("POST", path, body, headers),
		put: <A>(path: string, body?: unknown, headers?: Record<string, string>) =>
			req<A>("PUT", path, body, headers),
		delete: <A>(path: string) => req<A>("DELETE", path),
	}
}

const pollUntil = <A>(
	read: Effect.Effect<{ readonly status: number; readonly body: A }>,
	predicate: (result: { readonly status: number; readonly body: A }) => boolean,
) =>
	read.pipe(
		Effect.repeat({
			while: (result) => !predicate(result),
			schedule: Schedule.spaced("50 millis"),
			times: 40,
		}),
	)

const run = async <A>(
	body: (
		api: ReturnType<typeof makeClient> & {
			reads: { id: string; count: number }
			/** objects that refuse their next `eraseContents`, as one of the release before does */
			updating: Set<string>
			/** runs read as v0.0.9 left them when their delivery was deleted: marked, with all they held */
			marked: Set<string>
			/** the keys an automation object stored values under */
			cursors: Set<string>
			/** automations that answer some calls differently from what is stored */
			answering: Map<string, Partial<ReturnType<AutomationClient["Service"]["forAutomation"]>>>
		},
	) => Effect.Effect<A, never, Hosted | Scope.Scope>,
	outputs?: WorkflowOutputs["Service"],
): Promise<A> => {
	const answering: Parameters<typeof body>[0]["answering"] = new Map()
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model, context) =>
			makeAssistantReply(model, null, `Done: ${extractLastUserText(context)}`, 4, 2),
		{
			wrapAutomationClient: (client) => ({
				...client,
				forAutomation: (id) => ({ ...client.forAutomation(id), ...answering.get(id) }),
			}),
		},
	)
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const client = yield* AutomationClient
				const reads = { id: "", count: 0 }
				const updating = new Set<string>()
				const marked = new Set<string>()
				const cursors = new Set<string>()
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					outputs === undefined ? identity : Effect.provideService(WorkflowOutputs, outputs),
					Effect.provideService(AutomationClient, {
						...client,
						forAutomation: (id) => {
							const stub = client.forAutomation(id)
							return {
								...stub,
								setPollingCursor: (key, value) => {
									cursors.add(key)
									return stub.setPollingCursor(key, value)
								},
							}
						},
						forRun: (id) => {
							const stub = client.forRun(id)
							return {
								...stub,
								eraseContents: () =>
									Effect.suspend(() =>
										updating.delete(id)
											? Effect.die(new ObjectUpdating({ method: "eraseContents" }))
											: stub.eraseContents(),
									),
								getRecord: () =>
									Effect.suspend(() => {
										if (id === reads.id) {
											reads.count++
										}
										return stub.getRecord().pipe(
											Effect.map((record) =>
												marked.has(id)
													? {
															...record,
															details: {
																...record.details,
																delivery_sealed: true,
																delivery_erased: true,
															},
														}
													: record,
											),
										)
									}),
							}
						},
					}),
				)
				return yield* body({ ...makeClient(apiFetch), reads, updating, marked, cursors, answering })
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

const transformWorkflow = (name: string) => ({
	name,
	start: "produce",
	nodes: {
		produce: {
			type: "transform",
			items: "{{trigger.body.items}}",
			operation: { type: "map", fields: { value: "{{trigger.item}}" } },
			then: { out: "done", error: null },
		},
		done: { type: "end", result: "done" },
	},
})

describe("Automation branch access and top-level run node validation", () => {
	it.each([
		["its own step", "workflow_output_unavailable"],
		["an unjoined branch", "recovery_exhausted"],
	])("erases the output %s stored when the run failed with %s", (where, type) => {
		const inBranch = where === "an unjoined branch"
		let kept = true
		return run(
			(api) =>
				Effect.gen(function* () {
					const hold = {
						type: "approve",
						message: "Go on?",
						then: { approved: null, declined: null, timed_out: null },
					}
					const fork = {
						type: "parallel",
						branches: {
							left: { type: "inline", start: "hold" },
							right: { type: "inline", start: "end" },
						},
						then: { out: null, error: null },
					}
					const automation = yield* api.post<{ readonly id: string }>("/v1/automations", {
						name: "Erased outputs",
						...(inBranch
							? { start: "fork", nodes: { fork, hold, end: { type: "end" } } }
							: { start: "hold", nodes: { hold } }),
					})
					const started = yield* api.post<RunBody>(`/v1/automations/${automation.body.id}/run`)
					const path = `/v1/automation_runs/${started.body.id}`
					const waiting = yield* pollUntil(
						api.get<RunBody>(path),
						({ body }) =>
							body.status === "waiting" && (!inBranch || body.branch_waits?.length === 1),
					)
					const branch = waiting.body.branch_waits?.[0]?.branch_id
					expect(branch !== undefined).toBe(inBranch)
					const client = yield* AutomationClient
					const error = { type, message: "The run failed." }
					yield* client.forRun(started.body.id).endRun({
						status: "failed",
						outputsJson: JSON.stringify({ public_status: "failed", error }),
						error: error.message,
						positionJson: JSON.stringify(branch === undefined ? {} : { branch_ids: [branch] }),
						settlement: { public_status: "failed" },
					})
					const stored_output = { size_bytes: 3000, sha256: "0".repeat(64) }
					yield* client.forRun(branch ?? started.body.id).patchDetails({
						progress_json: JSON.stringify({
							steps: [
								{ node: "hold", type: "approve", exit: "approved", stored_output },
								{ node: "end", type: "end", exit: null, output: "private" },
							],
						}),
					})
					const output = `${path}/steps/1/output${branch === undefined ? "" : `?branch_id=${branch}`}`
					expect(yield* api.get(output)).toEqual({ status: 200, body: { output: "kept" } })
					const read = branch === undefined ? path : `${path}?branch_id=${branch}`
					expect(JSON.stringify(yield* api.get(read))).toContain("private")
					api.marked.add(started.body.id)
					expect(JSON.stringify(yield* api.get(read))).not.toContain("private")
					api.marked.clear()
					expect(yield* api.delete(`${path}/delivery`)).toEqual({
						status: 200,
						body: { deleted: true },
					})
					expect((yield* api.get(output)).status).toBe(404)
					expect((yield* api.get<{ readonly error: unknown }>(path)).body.error).toEqual({
						type,
						message: "The message was deleted with the run's delivery.",
					})
				}),
			{
				put: () => Effect.die("no output is stored here"),
				find: () => Effect.succeed({ reference: null }),
				get: () => Effect.sync(() => ({ stored: kept ? { output: "kept" } : null })),
				preview: () => Effect.succeed({}),
				eraseRun: () =>
					Effect.sync(() => {
						kept = false
						return {}
					}),
				eraseAutomation: () => Effect.succeed({}),
			},
		)
	})

	it("lists, reads and erases a run whose step error was stored too long", () =>
		run((api) =>
			Effect.gen(function* () {
				const automation = yield* api.post<{ readonly id: string }>("/v1/automations", {
					name: "Long error",
					start: "end",
					nodes: { end: { type: "end", result: "done" } },
				})
				const started = yield* api.post<RunBody>(`/v1/automations/${automation.body.id}/run`)
				const path = `/v1/automation_runs/${started.body.id}`
				yield* pollUntil(api.get<RunBody>(path), ({ body }) => body.status === "succeeded")
				const client = yield* AutomationClient
				const error = { type: "tool_failed", message: "x".repeat(5000) }
				const steps = [
					{ node: "end", type: "end", exit: "error", error: { ...error, message: "" } },
					{ node: "end", type: "end", exit: "error", output: "private", error },
				]
				yield* client
					.forRun(started.body.id)
					.patchDetails({ progress_json: JSON.stringify({ steps }) })
				const cut = { ...error, message: "x".repeat(4096) }
				const read = yield* api.get<RunBody>(path)
				expect(read.body.steps?.map((step) => step.error)).toEqual([
					{ ...error, message: "The step failed." },
					cut,
				])
				// refused because the run did not fail, not because it cannot be read
				expect((yield* api.post(`${path}/recover`)).status).toBe(409)
				const runs = `/v1/automations/${automation.body.id}/runs`
				for (const list of [runs, `${runs}?limit=1`, "/v1/automation_runs"]) {
					expect(yield* api.get(list)).toMatchObject({
						status: 200,
						body: { data: [{ id: started.body.id }] },
					})
				}
				const held = yield* client.forRun(started.body.id).getDetails()
				expect(held.progress_json).toContain(error.message)
				expect((yield* api.delete(`${path}/delivery`)).status).toBe(200)
				expect(JSON.stringify(yield* api.get(path))).not.toContain("private")
			}),
		))

	it("deletes a finished run's input, outputs and result, and keeps its history", () =>
		run((api) =>
			Effect.gen(function* () {
				const map = (then: string) => ({
					type: "transform",
					items: "{{trigger.body.items}}",
					operation: { type: "map", fields: { value: "{{trigger.item}}" } },
					then: { out: then, error: null },
				})
				const automation = yield* api.post<{ readonly id: string }>("/v1/automations", {
					name: "Deleted contents",
					start: "produce",
					nodes: {
						produce: map("fork"),
						fork: {
							type: "parallel",
							branches: {
								left: { type: "inline", start: "inside" },
								right: { type: "inline", start: "right_end" },
							},
							then: { out: "done", error: null },
						},
						inside: map("left_end"),
						right_end: { type: "end" },
						left_end: { type: "end", result: "{{nodes.produce.output}}" },
						done: { type: "end", result: "{{nodes.fork.output}}" },
					},
				})
				expect(automation.status, JSON.stringify(automation.body)).toBe(201)
				const input = { items: ["private"] }
				const start = (sent: unknown) =>
					api.post<RunBody>(
						`/v1/automations/${automation.body.id}/run_with_input`,
						{ input: sent },
						{ "idempotency-key": "deleted-run" },
					)
				const started = yield* start(input)
				const path = `/v1/automation_runs/${started.body.id}`
				const stored = (yield* AutomationClient).forAutomation(automation.body.id)
				const [keyed = ""] = [...api.cursors].filter((key) => key.includes("with-input"))
				const record = (yield* stored.getPollingCursor(keyed)) ?? ""
				expect(record).toContain("fingerprint")
				expect(record).not.toContain("private")
				// as v0.0.9 stored both
				yield* stored.setPollingCursor(
					keyed,
					JSON.stringify({ ...JSON.parse(record), fingerprint: JSON.stringify(input) }),
				)
				yield* stored.recordMcpEventFiring({
					firing_id: "firing",
					subscription_id: "subscription",
					event_id: "event",
					run_id: started.body.id,
					payload_json: JSON.stringify({ body: "private" }),
					status: "fired",
				})
				const sameRequest = Effect.gen(function* () {
					expect((yield* start(input)).body.id).toBe(started.body.id)
					expect((yield* start({ items: ["other"] })).status).toBe(409)
				})
				yield* sameRequest
				const before = (yield* pollUntil(
					api.get<RunBody>(path),
					({ body }) => body.status === "succeeded",
				)).body
				const left = before.steps?.find(({ node }) => node === "fork")?.branch_runs?.["left"] ?? ""
				const session = "session_00000000000000000000000000000001"
				for (const [index, state] of [
					{ type: "done", sessionId: session, output: "private" } as const,
					{ type: "failed", sessionId: null, errorType: "failed", message: "private" } as const,
				].entries()) {
					yield* (yield* AutomationClient)
						.forRun(started.body.id)
						.putBatchItem("produce", 1, { index, state })
				}
				const reads = [
					path,
					`${path}/steps/produce/batch_items?status=done`,
					`${path}/steps/produce/batch_items?status=failed`,
					`${path}?branch_id=${left}`,
					`/v1/automations/${automation.body.id}/runs`,
					"/v1/automation_runs",
				]
				for (const read of reads) {
					expect(JSON.stringify(yield* api.get(read)), read).toContain("private")
				}

				const showsNothing = Effect.gen(function* () {
					for (const read of reads) {
						const answer = yield* api.get(read)
						expect(answer.status).toBe(200)
						expect(JSON.stringify(answer), read).not.toContain("private")
					}
					for (const output of ["1/output", `1/output?branch_id=${left}`]) {
						expect((yield* api.get(`${path}/steps/${output}`)).status).toBe(404)
					}
				})
				api.marked.add(started.body.id)
				yield* showsNothing
				api.marked.clear()

				api.updating.add(left)
				expect((yield* api.delete(`${path}/delivery`)).status).toBe(503)
				for (let attempt = 0; attempt < 2; attempt += 1) {
					expect((yield* api.delete(`${path}/delivery`)).status).toBe(200)
				}
				yield* showsNothing
				expect(yield* stored.getPollingCursor(keyed)).not.toContain("private")
				expect(yield* stored.getMcpEventFiring("firing")).toMatchObject({
					run_id: started.body.id,
					payload_json: "{}",
				})
				yield* sameRequest
				expect((yield* api.get<RunBody>(path)).body.steps).toEqual(
					before.steps?.map(({ output: _output, ...step }) => step),
				)
				for (const id of [started.body.id, left]) {
					const object = (yield* AutomationClient).forRun(id)
					const held = [yield* object.getRun(), yield* object.getDetails()]
					expect(JSON.stringify([...held, yield* object.listForkBranches("fork")])).not.toContain(
						"private",
					)
				}
			}),
		))

	it("keeps a finished child's result until the run that started it has finished", () =>
		run((api) =>
			Effect.gen(function* () {
				const child = yield* api.post<{ readonly id: string }>("/v1/automations", {
					name: "Child",
					start: "end",
					nodes: { end: { type: "end", result: "{{trigger.body}}" } },
				})
				const parent = yield* api.post<{ readonly id: string }>("/v1/automations", {
					name: "Parent",
					start: "fork",
					nodes: {
						fork: {
							type: "parallel",
							branches: {
								child: { automation_id: child.body.id, input: "kept" },
								hold: { type: "inline", start: "hold" },
							},
							then: { out: null, error: null },
						},
						hold: {
							type: "approve",
							message: "Go on?",
							then: { approved: null, declined: null, timed_out: null },
						},
					},
				})
				const started = yield* api.post<RunBody>(`/v1/automations/${parent.body.id}/run`)
				const list = yield* pollUntil(
					api.get<{ readonly data: ReadonlyArray<RunBody> }>(
						`/v1/automations/${child.body.id}/runs`,
					),
					({ body }) => body.data[0]?.status === "succeeded",
				)
				const path = `/v1/automation_runs/${list.body.data[0]?.id ?? ""}`
				expect((yield* api.delete(`${path}/delivery`)).status).toBe(409)
				// as a parent cut between the child's start and its own wait
				const parentRun = (yield* AutomationClient).forRun(started.body.id)
				const { position_json } = yield* parentRun.getDetails()
				yield* parentRun.patchDetails({
					position_json: JSON.stringify({
						...parseRunPosition(position_json),
						pending_join: undefined,
					}),
				})
				expect((yield* api.delete(`${path}/delivery`)).status).toBe(409)
				expect((yield* api.get(path)).body).toMatchObject({ result: "kept" })
				yield* parentRun.patchDetails({ position_json, cancel_requested: true })
				const [direct] = parseRunPosition(position_json).branch_ids ?? []
				expect(
					yield* api.post(`/v1/automation_runs/${started.body.id}/approval`, {
						node: "hold",
						resolution: "approved",
						branch_id: direct,
					}),
				).toMatchObject({
					status: 409,
					body: { error: { message: expect.stringContaining("The run was cancelled.") } },
				})
				const directRun = (yield* AutomationClient).forRun(direct ?? "")
				expect(yield* directRun.getRun()).toMatchObject({ status: "waiting" })
				yield* parentRun.patchDetails({ cancel_requested: false })
				yield* api.post(`/v1/automation_runs/${started.body.id}/cancel`)
				yield* pollUntil(
					api.get<RunBody>(`/v1/automation_runs/${started.body.id}`),
					({ body }) => body.status === "cancelled",
				)
				expect((yield* api.delete(`${path}/delivery`)).status).toBe(200)
			}),
		))

	it(
		"blocks cross-tenant and unrelated branch_id reads while allowing reachable inline branches",
		{ timeout: 25_000 },
		() =>
			run((api) =>
				Effect.gen(function* () {
					const wsB = yield* api.post<{ readonly id: string }>("/v1/workspaces", {
						name: "Tenant B",
					})
					expect(wsB.status).toBe(201)
					const wsBHeaders = { [WORKSPACE_HEADER]: wsB.body.id }

					const wsBAuto = yield* api.post<{ readonly id: string }>(
						"/v1/automations",
						transformWorkflow("Tenant B secret workflow"),
						wsBHeaders,
					)
					const wsBWaitAuto = yield* api.post<{ readonly id: string }>(
						"/v1/automations",
						{
							name: "Tenant B waiting workflow",
							start: "hold",
							nodes: {
								hold: {
									type: "approve",
									message: "Tenant B secret approval",
									then: { approved: "done", declined: null, timed_out: null },
								},
								done: { type: "end", result: "approved" },
							},
						},
						wsBHeaders,
					)
					expect([wsBAuto.status, wsBWaitAuto.status]).toEqual([201, 201])

					const runB1Start = yield* api.post<RunBody>(
						`/v1/automations/${wsBAuto.body.id}/run_with_input`,
						{ input: { items: ["wsB-secret"] } },
						wsBHeaders,
					)
					const runB1 = yield* pollUntil(
						api.get<RunBody>(`/v1/automation_runs/${runB1Start.body.id}`, wsBHeaders),
						({ status, body }) => status === 200 && body.status === "succeeded",
					)
					expect(runB1.body.status).toBe("succeeded")

					const runB2Start = yield* api.post<RunBody>(
						`/v1/automations/${wsBWaitAuto.body.id}/run`,
						undefined,
						wsBHeaders,
					)
					const runB2 = yield* pollUntil(
						api.get<RunBody>(`/v1/automation_runs/${runB2Start.body.id}`, wsBHeaders),
						({ status, body }) => status === 200 && body.status === "waiting",
					)
					expect(runB2.body.status).toBe("waiting")

					const wsANestedAuto = yield* api.post<{ readonly id: string }>("/v1/automations", {
						name: "Tenant A nested parallel workflow",
						start: "outer",
						nodes: {
							outer: {
								type: "parallel",
								branches: {
									left: { type: "inline", start: "inner" },
									right: { type: "inline", start: "right_done" },
								},
								then: { out: "done", error: null },
							},
							inner: {
								type: "parallel",
								branches: {
									leaf: { type: "inline", start: "leaf_produce" },
									peer: { type: "inline", start: "peer_done" },
								},
								then: { out: "inner_done", error: null },
							},
							leaf_produce: {
								type: "transform",
								items: "{{trigger.body.items}}",
								operation: { type: "map", fields: { value: "{{trigger.item}}" } },
								then: { out: "leaf_hold", error: null },
							},
							leaf_hold: {
								type: "approve",
								message: "Tenant A leaf approval",
								then: { approved: "leaf_done", declined: null, timed_out: null },
							},
							leaf_done: { type: "end", result: "leaf" },
							peer_done: { type: "end", result: "peer" },
							inner_done: { type: "end", result: "inner" },
							right_done: { type: "end", result: "right" },
							done: { type: "end", result: "done" },
						},
					})
					expect(wsANestedAuto.status).toBe(201)

					const runAStart = yield* api.post<RunBody>(
						`/v1/automations/${wsANestedAuto.body.id}/run_with_input`,
						{ input: { items: ["wsA-leaf-value"] } },
					)
					const runAPath = `/v1/automation_runs/${runAStart.body.id}`
					const runAWaiting = yield* pollUntil(
						api.get<RunBody>(runAPath),
						({ status, body }) =>
							status === 200 && (body.branch_waits?.some((w) => w.node === "leaf_hold") ?? false),
					)
					const nestedBranchId = runAWaiting.body.branch_waits?.find(
						(w) => w.node === "leaf_hold",
					)?.branch_id
					expect(nestedBranchId).toBeDefined()
					if (nestedBranchId === undefined) {
						return
					}

					const readOnce = Effect.fnUntraced(function* (path: string) {
						Object.assign(api.reads, { id: runAStart.body.id, count: 0 })
						const response = yield* api.get<RunBody>(path)
						expect(api.reads).toMatchObject({ count: 1 })
						return response
					})
					const alias = `/v1/automations/${wsANestedAuto.body.id}/runs/1`
					expect(yield* readOnce(alias)).toEqual(yield* readOnce(runAPath))
					const wsAUnrelated = yield* api.post<{ readonly id: string }>(
						"/v1/automations",
						transformWorkflow("Tenant A unrelated workflow"),
					)
					const runA2Start = yield* api.post<RunBody>(
						`/v1/automations/${wsAUnrelated.body.id}/run_with_input`,
						{ input: { items: ["wsA-unrelated"] } },
					)
					yield* pollUntil(
						api.get<RunBody>(`/v1/automation_runs/${runA2Start.body.id}`),
						({ status, body }) => status === 200 && body.status === "succeeded",
					)

					// Cross-tenant, unrelated same-workspace, and self branch_id reads are all rejected.
					for (const forbidden of [runB1.body.id, runA2Start.body.id, runAStart.body.id]) {
						const q = `branch_id=${encodeURIComponent(forbidden)}`
						expect((yield* api.get<ErrorBody>(`${runAPath}?${q}`)).status).toBe(404)
						expect((yield* api.get<ErrorBody>(`${runAPath}/steps/1/output?${q}`)).status).toBe(404)
					}

					// Legitimate live nested inline branch reads succeed before parent settlement.
					const liveQ = `branch_id=${encodeURIComponent(nestedBranchId)}`
					expect(yield* api.get<RunBody>(`${runAPath}?${liveQ}`)).toMatchObject({
						status: 200,
						body: {
							branch_steps: {
								branch_id: nestedBranchId,
								steps: [{ node: "leaf_produce", output: [{ value: "wsA-leaf-value" }] }],
							},
						},
					})
					expect(yield* api.get(`${runAPath}/steps/1/output?${liveQ}`)).toEqual({
						status: 200,
						body: { output: [{ value: "wsA-leaf-value" }] },
					})

					// Defense-in-depth: injected foreign branch IDs are skipped by loadBranchWaits & readBranchSteps.
					const runAStub = (yield* AutomationClient).forRun(runAStart.body.id)
					const originalPos = parseRunPosition((yield* runAStub.getDetails()).position_json)
					yield* runAStub.patchDetails({
						position_json: JSON.stringify({
							...originalPos,
							branch_ids: [...(originalPos.branch_ids ?? []), runB2.body.id],
						}),
					})
					const waitsCheck = yield* api.get<RunBody>(runAPath)
					expect(waitsCheck.body.branch_waits?.map((w) => w.branch_id)).toEqual([nestedBranchId])
					expect(
						(yield* api.get<ErrorBody>(
							`${runAPath}?branch_id=${encodeURIComponent(runB2.body.id)}`,
						)).status,
					).toBe(404)
					yield* runAStub.patchDetails({ position_json: JSON.stringify(originalPos) })

					const leafRun = (yield* AutomationClient).forRun(nestedBranchId)
					const between = originalPos.branch_ids ?? []
					for (const [stopped, says] of [
						[runAStub, "The run was cancelled."],
						[(yield* AutomationClient).forRun(between[0] ?? ""), "The branch was cancelled."],
					] as const) {
						yield* stopped.patchDetails({ cancel_requested: true })
						expect(
							yield* api.post(`${runAPath}/approval`, {
								node: "leaf_hold",
								resolution: "approved",
								branch_id: nestedBranchId,
							}),
						).toMatchObject({
							status: 409,
							body: { error: { message: expect.stringContaining(says) } },
						})
						expect(yield* leafRun.getRun()).toMatchObject({ status: "waiting" })
						yield* stopped.patchDetails({ cancel_requested: false })
					}

					// Approve leaf wait and verify both direct and nested branch reads work after settlement.
					expect(
						(yield* api.post(`${runAPath}/approval`, {
							node: "leaf_hold",
							resolution: "approved",
							branch_id: nestedBranchId,
						})).status,
					).toBe(200)
					const settledRunA = yield* pollUntil(
						api.get<RunBody>(runAPath),
						({ status, body }) => status === 200 && body.status === "succeeded",
					)
					expect(yield* readOnce(alias)).toEqual(settledRunA)
					const answerAgain = (resolution: string, branch_id: string) =>
						api.post<ErrorBody>(`${runAPath}/approval`, {
							node: "leaf_hold",
							resolution,
							branch_id,
						})
					yield* runAStub.patchDetails({ cancel_requested: true })
					expect((yield* answerAgain("approved", nestedBranchId)).status).toBe(200)
					yield* runAStub.patchDetails({ cancel_requested: false })
					expect(yield* answerAgain("declined", nestedBranchId)).toMatchObject({
						status: 409,
						body: {
							error: {
								message: expect.stringContaining("was already approved. The run has finished."),
							},
						},
					})
					expect((yield* answerAgain("approved", runB2.body.id)).status).toBe(409)
					const outerLeftId = settledRunA.body.steps?.[0]?.branch_runs?.["left"]
					expect(outerLeftId).toBeDefined()
					if (outerLeftId !== undefined) {
						expect(
							(yield* api.get<RunBody>(`${runAPath}?branch_id=${encodeURIComponent(outerLeftId)}`))
								.status,
						).toBe(200)
					}
					expect(yield* readOnce(`${runAPath}?${liveQ}`)).toMatchObject({
						status: 200,
						body: { branch_steps: { branch_id: nestedBranchId } },
					})
					expect(yield* api.get(`${runAPath}/steps/1/output?${liveQ}`)).toEqual({
						status: 200,
						body: { output: [{ value: "wsA-leaf-value" }] },
					})
				}),
			),
	)

	it(
		"rejects cross-tenant and archived child automations in top-level run nodes",
		{ timeout: 25_000 },
		() =>
			run((api) =>
				Effect.gen(function* () {
					const wsB = yield* api.post<{ readonly id: string }>("/v1/workspaces", {
						name: "Tenant B child owner",
					})
					expect(wsB.status).toBe(201)
					const wsBHeaders = { [WORKSPACE_HEADER]: wsB.body.id }
					const simpleChild = (name: string) => ({
						name,
						start: "done",
						nodes: { done: { type: "end", result: "ok" } },
					})

					const wsBChild = yield* api.post<{ readonly id: string }>(
						"/v1/automations",
						simpleChild("Foreign child"),
						wsBHeaders,
					)
					const wsAActive = yield* api.post<{ readonly id: string }>(
						"/v1/automations",
						simpleChild("Active local child"),
					)
					const wsAArchived = yield* api.post<{ readonly id: string }>(
						"/v1/automations",
						simpleChild("Archived local child"),
					)
					expect([wsBChild.status, wsAActive.status, wsAArchived.status]).toEqual([201, 201, 201])
					expect((yield* api.post(`/v1/automations/${wsAArchived.body.id}/archive`)).status).toBe(
						200,
					)

					const runGraph = (childId: string) => ({
						start: "delegate",
						nodes: {
							delegate: { type: "run", automation_id: childId, then: { out: "done", error: null } },
							done: { type: "end", result: "ok" },
						},
					})
					const expectedError = {
						error: {
							code: "automation_graph_unusable",
							message: "delegate: choose an available child Automation in this workspace.",
						},
					}

					expect(
						yield* api.post<ErrorBody>("/v1/automations", {
							name: "Cross-tenant top-level run",
							...runGraph(wsBChild.body.id),
						}),
					).toMatchObject({ status: 400, body: expectedError })

					expect(
						yield* api.post<ErrorBody>("/v1/automations", {
							name: "Archived child top-level run",
							...runGraph(wsAArchived.body.id),
						}),
					).toMatchObject({ status: 400, body: expectedError })

					expect(
						yield* api.post<ErrorBody>("/v1/automations/test", {
							...runGraph(wsBChild.body.id),
							trigger: { body: {} },
						}),
					).toMatchObject({ status: 400, body: expectedError })

					const validParent = yield* api.post<{ readonly id: string }>("/v1/automations", {
						name: "Valid local top-level run",
						...runGraph(wsAActive.body.id),
					})
					expect(validParent.status).toBe(201)

					expect(
						yield* api.post<ErrorBody>(
							`/v1/automations/${validParent.body.id}`,
							runGraph(wsBChild.body.id),
						),
					).toMatchObject({ status: 400, body: expectedError })

					expect(
						yield* api.put<ErrorBody>(`/v1/automations/${validParent.body.id}/draft`, {
							revision: 0,
							base_revision: 1,
							definition: { name: "Draft with foreign child", ...runGraph(wsBChild.body.id) },
						}),
					).toMatchObject({ status: 400, body: expectedError })

					const child = wsAActive.body.id
					const missing = (yield* AutomationClient).forAutomation("auto_missing")
					const late = yield* api.post<{ readonly id: string }>("/v1/automations", {
						name: "Waits before its child",
						start: "pause",
						nodes: {
							pause: { type: "wait", for: 1, then: { out: "delegate" } },
							...runGraph(child).nodes,
						},
					})
					const workspace = "/v1/workspaces/ws_default"
					const admission = (new_work: "paused" | "allowed") =>
						api.post(workspace, { admission: { new_work } })
					for (const [parent, before, reason] of [
						[
							validParent.body.id,
							Effect.sync(() =>
								api.answering.set(child, {
									getConfig: missing.getConfig,
									getRecord: missing.getRecord,
								}),
							),
							"no longer exists. Choose another one in this step, then rerun.",
						],
						[
							validParent.body.id,
							Effect.sync(() =>
								api.answering.set(child, {
									admitRun: () =>
										Effect.succeed({
											admitted: false,
											reason: "at_capacity",
											activeCount: 0,
											unchecked: [],
										}),
								}),
							),
							"could not be started now. Rerun to try again.",
						],
						[
							late.body.id,
							Effect.void,
							"could not be started because the workspace is paused. Rerun after it resumes.",
						],
						[
							validParent.body.id,
							api.post(`/v1/automations/${child}/archive`),
							"is archived. Choose another one in this step, then rerun.",
						],
					] as const) {
						yield* before
						const fired = yield* api.post<RunBody>(`/v1/automations/${parent}/run`)
						const read = api.get<RunBody>(`/v1/automation_runs/${fired.body.id}`)
						if (parent === late.body.id) {
							yield* pollUntil(read, ({ body }) => body.status === "waiting")
							yield* admission("paused")
						}
						const failed = yield* pollUntil(read, ({ body }) => body.status === "failed")
						expect(failed.body).toMatchObject({
							error: {
								type: "workflow_child_unavailable",
								message: `Child automation ${child} ${reason}`,
							},
						})
						yield* admission("allowed")
						api.answering.clear()
					}
				}),
			),
	)
})
