import { describe, expect, it } from "@effect/vitest"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import type { AutomationGraph, AutomationQuestion, AutomationRunStep } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import type * as Schema from "effect/Schema"
import {
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import type { AutomationEffects } from "../src/Automation/Graph.ts"
import {
	DEFAULT_GRAPH,
	conditionHolds,
	decideExit,
	decodeGraph,
	encodeGraph,
	graphProblems,
	renderStartingMessage,
	expectedArtifactVersion,
	renderTemplate,
	triggerContext,
	walkGraph,
	workflowInputsBefore,
	workflowOutputBranches,
	workflowRecoveryPoint,
} from "../src/Automation/Graph.ts"
import { workflowRunDeadlineSeconds } from "../src/Automation/AutomationRunDeadline.ts"
import { sessionAutomationGraphProblems } from "../src/Automation/SessionAutomationGraph.ts"

it("adds one longest wait including default child timeouts to the workflow budget", () => {
	const day = 86_400
	const deadline = (step: unknown) =>
		workflowRunDeadlineSeconds(
			JSON.stringify({ start: "step", nodes: { step, done: { type: "end" } } }),
			day,
		)
	const child = { automation_id: "auto_child" }
	const then = { out: "done", error: null }
	expect(deadline({ type: "end" })).toBe(day)
	expect(deadline({ type: "run", ...child, then })).toBe(day * 2)
	expect(
		deadline({
			type: "each",
			items: "{{trigger.body.items}}",
			do: { type: "run", ...child },
			then,
		}),
	).toBe(day * 2)
	expect(
		deadline({ type: "parallel", branches: { a: child, b: { ...child, timeout: 1 } }, then }),
	).toBe(day * 2)
	expect(
		deadline({
			type: "parallel",
			branches: { a: child, b: { ...child, timeout: day * 30 } },
			then,
		}),
	).toBe(day * 31)
	expect(
		deadline({
			type: "wait",
			until: { signal: "go", timeout: 60 },
			then: { out: "done", timed_out: null },
		}),
	).toBe(day + 60)
})

describe("Session-created workflows", () => {
	const sessionId = "sess_follow_up"
	const message = {
		type: "message",
		session_id: sessionId,
		text: "CI needs attention.",
		then: { out: "done", error: null },
	} as const
	const graph = {
		start: "check",
		nodes: {
			check: { type: "code", script: "return true", then: { out: "changed", error: null } },
			changed: {
				type: "if",
				cases: [
					{
						when: { all: [{ value: "{{nodes.check.output}}", op: "equals", to: true }] },
						then: "message",
					},
				],
				else: null,
			},
			message,
			done: { type: "end" },
		},
	} satisfies AutomationGraph

	it("accepts a script and condition that lead to a message for the creating Session", () => {
		expect(sessionAutomationGraphProblems(graph, sessionId)).toEqual([])
	})

	it("refuses messages that could resolve to another Session", () => {
		for (const target of ["sess_other", "{{trigger.body.session_id}}"]) {
			expect(
				sessionAutomationGraphProblems(
					{ ...graph, nodes: { ...graph.nodes, message: { ...message, session_id: target } } },
					sessionId,
				),
			).toContain("message: a follow-up must name the creating Session.")
		}
	})

	it("refuses a guarded script and a workflow that could send two messages", () => {
		const check = { ...graph.nodes.check, guard: { ask: "Does CI need attention?" } }
		expect(
			sessionAutomationGraphProblems(
				{
					...graph,
					nodes: { ...graph.nodes, check, done: { ...message, then: { out: null, error: null } } },
				},
				sessionId,
			),
		).toEqual([
			"check: Session-created scripts cannot use model guards.",
			"message: a follow-up message can lead only to an end node.",
			"A Session-created workflow needs exactly one message node.",
		])
	})
})

const issue = triggerContext({
	trigger: "manual",
	scheduled_at: null,
	delivery: {
		source: "github",
		event: "issues.opened",
		body: JSON.stringify({
			action: "opened",
			issue: { title: "Crash on launch", comments: 3, labels: ["bug", "p1"] },
		}),
	},
})

const yesNo: AutomationQuestion = { type: "yes_no", ask: "Does this need a maintainer?" }

describe("inline workflow branches", () => {
	const workflow = {
		start: "prepare",
		nodes: {
			prepare: { type: "code", script: "return 'ready'", then: { out: "fork", error: null } },
			fork: {
				type: "parallel",
				branches: {
					left: { type: "inline", start: "left_first" },
					right: { type: "inline", start: "right_end" },
				},
				then: { out: "joined", error: null },
			},
			left_first: {
				type: "if",
				cases: [
					{
						when: { all: [{ value: "{{nodes.prepare.output}}", op: "equals", to: "ready" }] },
						then: "left_end",
					},
				],
				else: null,
			},
			left_end: { type: "end", result: "{{nodes.prepare.output}}" },
			right_end: { type: "end", result: "right" },
			joined: { type: "end", result: "{{nodes.fork.output.left.result}}" },
		},
	} as const
	type WorkflowDocument = { readonly start: string; readonly nodes: unknown }
	const validate = (graph: WorkflowDocument) =>
		graphProblems(Option.getOrThrow(decodeGraph(JSON.stringify(graph))))

	it("admits a branch that uses a parent output and reads its result through the join", () => {
		expect(validate(workflow)).toEqual([])
	})

	it("offers only the outputs available on every path at each branch and its join", () => {
		expect(workflowInputsBefore(workflow, "left_first")).toEqual(["prepare"])
		expect(workflowInputsBefore(workflow, "left_end")).toEqual(["prepare", "left_first"])
		expect(workflowInputsBefore(workflow, "right_end")).toEqual(["prepare"])
		expect(workflowInputsBefore(workflow, "joined")).toEqual(["prepare", "fork"])
	})

	it("selects only the inline branches needed to locate earlier outputs", () => {
		const nested = {
			...workflow,
			nodes: {
				...workflow.nodes,
				left_end: {
					type: "parallel",
					branches: {
						measurement: { type: "inline", start: "measurement" },
						comparison: { type: "inline", start: "comparison" },
					},
					then: { out: null, error: null },
				},
				measurement: { type: "end" },
				comparison: { type: "end" },
			},
		} as const
		expect(workflowOutputBranches(nested, ["prepare", "measurement", "left_first"])).toEqual([
			{ fork: "left_end", name: "measurement" },
			{ fork: "fork", name: "left" },
		])
		expect(workflowOutputBranches(nested, ["prepare", "fork"])).toEqual([])
	})

	it("refuses a branch that shares a node with another branch or the parent", () => {
		for (const target of ["right_end", "joined"]) {
			const left = { ...workflow.nodes.left_first, else: target }
			expect(validate({ ...workflow, nodes: { ...workflow.nodes, left_first: left } })).toContain(
				`fork: branch "left" cannot share node "${target}".`,
			)
		}
	})

	it("keeps another branch's outputs and pre-join outputs out of scope", () => {
		const right = { type: "end", result: "{{nodes.left_end.output}}" }
		const left = { type: "end", result: "{{nodes.fork.output}}" }
		expect(
			validate({ ...workflow, nodes: { ...workflow.nodes, left_end: left, right_end: right } }),
		).toEqual([
			'left_end: "fork" must run before this reference on every path.',
			'right_end: "left_end" must run before this reference on every path.',
		])
	})

	it("refuses a repeat from a branch into the parent sequence", () => {
		const edge = workflow.nodes.left_first.cases[0]
		const left = {
			...workflow.nodes.left_first,
			cases: [{ ...edge, then: "prepare" }],
			repeat: { exit: "case_1", max_attempts: 2, exhausted: "left_end" },
		}
		expect(validate({ ...workflow, nodes: { ...workflow.nodes, left_first: left } })).toContain(
			"left_first: the repeated exit must point back to a node that always precedes this step, or to this step itself.",
		)
	})

	it.effect("starts each inline branch before joining and routes the named result", () =>
		Effect.gen(function* () {
			const graph = Option.getOrThrow(decodeGraph(JSON.stringify(workflow)))
			const trace: Array<string> = []
			const parentSteps: Array<AutomationRunStep> = []
			const effects: AutomationEffects<never> = {
				startStep: () => Effect.succeed({ at: 0, stop: null }),
				finishStep: (_position, _startedAt, step) =>
					Effect.sync(() => {
						parentSteps.push(step)
						return step
					}),
				code: () => Effect.succeed({ output: "ready" }),
				http: () => Effect.die("Unexpected HTTP step"),
				tool: () => Effect.die("Unexpected tool step"),
				agent: () => Effect.die("Unexpected Agent step"),
				wait: () => Effect.die("Unexpected wait"),
				child: () => Effect.die("Unexpected child Automation"),
				parallelFork: ({ id, branches, position }) =>
					Effect.gen(function* () {
						for (const { index, name, spec } of branches) {
							trace.push(`start:${id}/${index}:${"start" in spec ? spec.start : name}:${position}`)
						}
						const prefix = [...parentSteps]
						return yield* Effect.forEach(
							branches,
							({ name, spec }) =>
								Effect.gen(function* () {
									trace.push(`join:${name}`)
									if (!("start" in spec)) {
										return yield* Effect.die("Unexpected child Automation")
									}
									const branchEffects = {
										...effects,
										finishStep: (_position: number, _startedAt: number, step: AutomationRunStep) =>
											Effect.succeed(step),
									}
									const outcome = yield* walkGraph(
										{ ...graph, start: spec.start },
										() => issue,
										answering([]),
										branchEffects,
										false,
										undefined,
										{ inputs: prefix },
									)
									if (outcome.kind !== "completed") {
										return yield* Effect.die("The inline branch did not reach its end node.")
									}
									return { name, result: Result.succeed({ result: outcome.result ?? null }) }
								}),
							{ concurrency: "unbounded" },
						)
					}),
			}
			const run = yield* walkGraph(graph, () => issue, answering([]), effects)
			expect(trace.slice(0, 2)).toEqual(["start:fork/1:left_first:2", "start:fork/2:right_end:2"])
			expect(trace.slice(2).sort()).toEqual(["join:left", "join:right"])
			expect(run).toMatchObject({
				kind: "completed",
				result: "ready",
				steps: [
					{ node: "prepare", exit: "out" },
					{
						node: "fork",
						exit: "out",
						branch_exits: { left: "out", right: "out" },
						output: { left: { result: "ready" }, right: { result: "right" } },
					},
					{ node: "joined", exit: null },
				],
			})
		}),
	)

	it.effect("retains the completed sibling result when an inline branch fails", () =>
		Effect.gen(function* () {
			const graph = Option.getOrThrow(decodeGraph(JSON.stringify(workflow)))
			const storageWrites: Array<unknown> = []
			const reference = { size_bytes: 43, sha256: "a".repeat(64), preview: "right" }
			const effects: AutomationEffects<never> = {
				startStep: () => Effect.succeed({ at: 0, stop: null }),
				finishStep: (_position, _startedAt, step) => Effect.succeed(step),
				code: () => Effect.succeed({ output: "ready" }),
				http: () => Effect.die("Unexpected HTTP step"),
				tool: () => Effect.die("Unexpected tool step"),
				agent: () => Effect.die("Unexpected Agent step"),
				wait: () => Effect.die("Unexpected wait"),
				child: () => Effect.die("Unexpected child Automation"),
				parallelFork: ({ branches }) =>
					Effect.succeed(
						branches.map(({ name }) => ({
							name,
							result:
								name === "left"
									? Result.fail({
											error_type: "workflow_http_error",
											message: "The upstream service did not respond.",
											unrecoverable: false,
										})
									: Result.succeed({ status: "succeeded", result: "right" }),
						})),
					),
				storeOutput: (node, output) =>
					Effect.sync(() => {
						storageWrites.push({ node, output })
						return reference
					}),
			}
			const run = yield* walkGraph(graph, () => issue, answering([]), effects)
			expect(run).toMatchObject({
				kind: "failed",
				error_type: "workflow_http_error",
				steps: [
					{ node: "prepare", exit: "out" },
					{
						node: "fork",
						exit: "error",
						branch_exits: { left: "error", right: "out" },
						stored_output: reference,
					},
				],
			})
			expect(storageWrites).toEqual([
				{ node: "fork", output: { right: { status: "succeeded", result: "right" } } },
			])

			const unavailableStorage = yield* walkGraph(graph, () => issue, answering([]), {
				...effects,
				storeOutput: () =>
					Effect.fail({
						error_type: "workflow_output_unavailable",
						message: "The output could not be stored.",
						unrecoverable: false,
					}),
			})
			expect(unavailableStorage).toMatchObject({
				kind: "failed",
				error_type: "workflow_http_error",
			})
			expect(unavailableStorage.steps.at(-1)?.stored_output).toBeUndefined()
			expect(unavailableStorage.steps.at(-1)?.output).toBeUndefined()
		}),
	)
})

it.effect("comes back to the step that ran out of time when a run is cut after recording it", () =>
	Effect.gen(function* () {
		const call = {
			type: "http",
			method: "GET",
			url: "https://example.com",
			then: { out: null, error: null, refused: null },
		}
		const graph = Option.getOrThrow(decodeGraph(JSON.stringify({ start: "call", nodes: { call } })))
		const recorded: Array<AutomationRunStep> = []
		let next: string | null | undefined
		const effects: AutomationEffects<never> = {
			startStep: () => Effect.succeed({ at: 1, stop: "timed_out" }),
			code: () => Effect.die("Unexpected code step"),
			http: () => Effect.die("Unexpected HTTP step"),
			tool: () => Effect.die("Unexpected tool step"),
			agent: () => Effect.die("Unexpected Agent step"),
			wait: () => Effect.die("Unexpected wait"),
			child: () => Effect.die("Unexpected child Automation"),
			parallelFork: () => Effect.die("Unexpected parallel branches"),
			resumeStepStartedAt: (_node, visit) => (visit === 1 ? 1 : undefined),
			finishStep: (_position, _startedAt, step, then) =>
				Effect.sync(() => {
					recorded.push(step)
					next = then
					return step
				}),
		}
		const late = { kind: "failed", error_type: "workflow_deadline" }
		expect(yield* walkGraph(graph, () => issue, answering([]), effects)).toMatchObject(late)
		expect(next).toBe("call")
		expect(
			yield* walkGraph(graph, () => issue, answering([]), {
				...effects,
				priorSteps: [...recorded],
			}),
		).toMatchObject(late)
		expect(recorded).toHaveLength(1)
	}),
)

it.effect("maps and filters a list in order while preserving the JSON types of mapped fields", () =>
	Effect.gen(function* () {
		const graph = Option.getOrThrow(
			decodeGraph(
				JSON.stringify({
					start: "select",
					nodes: {
						select: {
							type: "transform",
							items: "{{trigger.body}}",
							operation: {
								type: "filter",
								where: { all: [{ value: "{{trigger.item.ready}}", op: "equals", to: true }] },
							},
							then: { out: "map", error: null },
						},
						map: {
							type: "transform",
							items: "{{nodes.select.output}}",
							operation: {
								type: "map",
								fields: {
									" Order.ID ": "{{trigger.item.id}}",
									ready: "{{trigger.item.ready}}",
									tags: "{{trigger.item.tags}}",
									position: "{{trigger.index}}",
									["__proto__"]: "literal",
								},
							},
							then: { out: "done", error: null },
						},
						done: { type: "end", result: "{{nodes#/map/output/0/%20Order.ID%20}}" },
					},
				}),
			),
		)
		expect(graphProblems(graph)).toEqual([])
		const body = [
			{ id: 7, ready: true, tags: ["a"] },
			{ id: 11, ready: false, tags: [] },
			{ id: 13, ready: true, tags: ["b"] },
		]
		const result = yield* walkGraph(
			graph,
			() => ({ ...issue, body }),
			() => Effect.die(new Error("The transform called a model.")),
		)
		expect(result).toMatchObject({
			kind: "completed",
			result: "7",
			steps: [
				{ node: "select", exit: "out", output: [body[0], body[2]] },
				{
					node: "map",
					exit: "out",
					output: [
						{ " Order.ID ": 7, ready: true, tags: ["a"], position: 0, ["__proto__"]: "literal" },
						{ " Order.ID ": 13, ready: true, tags: ["b"], position: 1, ["__proto__"]: "literal" },
					],
				},
				{ node: "done" },
			],
		})
		expect(JSON.stringify(result.steps[1]?.output)).toContain('"__proto__":"literal"')
		const invalid = yield* walkGraph(
			graph,
			() => ({ ...issue, body: false }),
			() => Effect.die(new Error("The transform called a model.")),
		)
		expect(invalid).toMatchObject({
			kind: "failed",
			error_type: "workflow_transform_items_invalid",
			message: "{{trigger.body}} resolved to false, not a list.",
			steps: [{ node: "select", exit: "error" }],
		})
		const itemsMessage = (body: Schema.Json) =>
			Effect.map(
				walkGraph(
					graph,
					() => ({ ...issue, body }),
					() => Effect.die(new Error("The transform called a model.")),
				),
				(outcome) => (outcome.kind === "failed" ? outcome.message : outcome.kind),
			)
		expect(yield* itemsMessage(null)).toBe(
			"{{trigger.body}} resolved to nothing: run with input that holds it, or point items at a list.",
		)
		expect(yield* itemsMessage(Array.from({ length: 73 }, (_, id) => ({ id })))).toBe(
			"{{trigger.body}} resolved to a list of 73 items; a node takes at most 50.",
		)
		const withTag = (bytes: number) =>
			walkGraph(
				graph,
				() => ({ ...issue, body: [{ id: 7, ready: true, tags: ["x".repeat(bytes)] }] }),
				() => Effect.die(new Error("The transform called a model.")),
			)
		expect(yield* withTag(16_384)).toMatchObject({ kind: "completed" })
		expect(yield* withTag(MAX_AUTOMATION_STORED_OUTPUT_BYTES)).toMatchObject({
			kind: "failed",
			error_type: "workflow_transform_output_too_large",
			steps: [{ node: "select", exit: "error" }],
		})
		const nonReference = {
			start: "select",
			nodes: {
				select: {
					type: "transform",
					items: "List: {{trigger.body}}",
					operation: { type: "map", fields: { name: "prefix {{trigger.item.name}}" } },
					then: { out: "done", error: null },
				},
				done: { type: "end" },
			},
		} satisfies AutomationGraph
		expect(graphProblems(nonReference)).toEqual([
			"select: items must be a single reference to a list.",
			'select: mapped field "name" needs a literal or a single reference.',
		])
	}),
)

it("rejects invalid transform field names instead of dropping them", () => {
	for (const name of ["", "  ", "too\nlong", "x".repeat(129)]) {
		const graph = {
			start: "map",
			nodes: {
				map: {
					type: "transform",
					items: "{{trigger.body}}",
					operation: { type: "map", fields: { id: 1, [name]: true } },
					then: { out: null, error: null },
				},
			},
		}
		expect(Option.isNone(decodeGraph(JSON.stringify(graph)))).toBe(true)
	}
})

it("offers step samples only from nodes that run on every path to the consumer", () => {
	const graph = {
		start: "route",
		nodes: {
			route: {
				type: "if",
				cases: [
					{ when: { all: [{ op: "exists", value: "{{trigger.body.extra}}" }] }, then: "extra" },
				],
				else: "done",
			},
			extra: { type: "code", script: "return 42", then: { out: "done", error: null } },
			done: { type: "end" },
		},
	} satisfies AutomationGraph
	expect(workflowInputsBefore(graph, "route")).toEqual([])
	expect(workflowInputsBefore(graph, "extra")).toEqual(["route"])
	expect(workflowInputsBefore(graph, "done")).toEqual(["route"])
	expect(workflowInputsBefore(graph, "removed")).toEqual([])
})

const gated: AutomationGraph = {
	start: "opened",
	nodes: {
		opened: {
			type: "if",
			cases: [
				{
					when: { all: [{ value: "{{trigger.body.action}}", op: "equals", to: "opened" }] },
					then: "worth",
				},
			],
			else: null,
		},
		worth: {
			type: "decide",
			input: "{{trigger.body.issue.title}}",
			question: yesNo,
			then: { yes: "agent", no: null, unsure: "agent" },
		},
		agent: { type: "agent" },
	},
}

const answering = (probabilities: ReadonlyArray<number>) => () =>
	Effect.succeed({ probabilities, input_tokens: 14 })

describe("automation graph", () => {
	it.effect("resolves JSON Pointer fields without changing dotted template paths", () =>
		Effect.gen(function* () {
			const graph: AutomationGraph = {
				start: "notify",
				nodes: {
					notify: {
						type: "tool",
						target: { type: "mcp", url: "https://tools.example.com/mcp", name: "notify" },
						vault_id: "vlt_notifications",
						credential_id: "vcrd_notifications",
						arguments: {
							selected: "{{trigger#/body/vendor.name/0/m~1~0/}}",
							braces: "Value {{trigger#/body/%7D%7D}}",
							invalidIndex: "{{trigger#/body/labels/01}}",
							legacyIndex: "{{trigger.body.labels.01}}",
							legacyKey: "{{trigger.body.vendor#/name}}",
						},
						then: { out: null, error: null },
					},
				},
			}
			expect(graphProblems(graph)).toEqual([])
			const context = {
				...issue,
				body: {
					"vendor.name": [{ "m/~": { "": false } }],
					"}}": "closed",
					labels: ["first", "second"],
					"vendor#/name": 42,
				},
			}
			const preview = yield* walkGraph(graph, () => context, answering([]))
			expect(preview.action?.arguments).toEqual({
				selected: false,
				braces: "Value closed",
				invalidIndex: null,
				legacyIndex: "second",
				legacyKey: 42,
			})
		}),
	)

	it("refuses a reference to the output of a step that has none", () => {
		const graph = (reference: string) =>
			decodeGraph(
				JSON.stringify({
					start: "hold",
					nodes: {
						hold: {
							type: "wait",
							until: { signal: "ready", timeout: 60 },
							then: { out: "done", timed_out: "done" },
						},
						done: { type: "end", result: `Resumed: {{nodes.hold.${reference}}}` },
					},
				}),
			)
		expect(graphProblems(Option.getOrThrow(graph("output")))).toEqual([
			'done: "hold" is a step of type wait, which has no output. {{nodes.hold.answer}} is the exit it took.',
		])
		expect(graphProblems(Option.getOrThrow(graph("answer")))).toEqual([])
	})
	it("validates upstream nodes and URI escapes in JSON Pointer references", () => {
		const graph = (result: string): AutomationGraph => ({
			start: "first",
			nodes: {
				first: { type: "end", result },
			},
		})
		expect(graphProblems(graph("{{nodes#/first/output/a.b}}"))).toContain(
			'first: "first" must run before this reference on every path.',
		)
		expect(graphProblems(graph("{{trigger#/body/%ZZ}}"))).toHaveLength(1)
		expect(graphProblems(graph("{{trigger#/body/~3}}"))).toHaveLength(1)
	})

	it("recovers only a terminal repeatable failure without revisiting the completed workflow prefix", () => {
		const check = {
			type: "http",
			method: "GET",
			url: "https://api.example.com/status",
			then: { out: "done", error: null },
		} as const
		const graph: AutomationGraph = {
			start: "publish",
			nodes: {
				publish: {
					type: "http",
					method: "POST",
					url: "https://api.example.com/updates",
					then: { out: "check", error: null },
				},
				check,
				done: { type: "end" },
			},
		}
		const prior = { node: "publish", type: "http", exit: "out", output: { id: 42 } } as const
		const failed = {
			node: "check",
			type: "http",
			exit: "error",
			error: { type: "http_network_error", message: "The destination did not respond." },
		} as const
		expect(workflowRecoveryPoint(graph, [prior, failed])).toEqual({ node: "check", position: 2 })
		expect(workflowRecoveryPoint(graph, [prior])).toBeUndefined()
		expect(workflowRecoveryPoint(graph, [prior, failed, { ...failed, visit: 2 }])).toBeUndefined()
		expect(
			workflowRecoveryPoint(
				{ ...graph, nodes: { ...graph.nodes, check: { ...check, method: "POST" } } },
				[prior, failed],
			),
		).toBeUndefined()
		expect(
			workflowRecoveryPoint(
				{
					...graph,
					nodes: { ...graph.nodes, check: { ...check, then: { ...check.then, out: "publish" } } },
				},
				[prior, failed],
			),
		).toBeUndefined()
		expect(
			workflowRecoveryPoint(graph, [
				{
					...prior,
					error: { type: "http_outcome_unconfirmed", message: "Check the destination." },
				},
				failed,
			]),
		).toBeUndefined()
	})

	it.effect("previews resolved tool arguments with their JSON types before dispatch", () =>
		Effect.gen(function* () {
			const graph = Option.getOrThrow(
				decodeGraph(
					JSON.stringify({
						start: "notify",
						nodes: {
							notify: {
								type: "tool",
								target: { type: "mcp", url: "https://tools.example.com/mcp", name: "notify" },
								vault_id: "vlt_notifications",
								credential_id: "vcrd_notifications",
								arguments: {
									text: "New issue: {{trigger.body.issue.title}}",
									comments: "{{trigger.body.issue.comments}}",
									labels: "{{trigger.body.issue.labels}}",
								},
								then: { out: "done", error: null },
							},
							done: { type: "end" },
						},
					}),
				),
			)
			const preview = yield* walkGraph(graph, () => issue, answering([]))
			expect(preview).toEqual({
				kind: "waiting",
				steps: [{ node: "notify", type: "tool", exit: null }],
				action: {
					type: "tool",
					node: "notify",
					name: "notify",
					arguments: { text: "New issue: Crash on launch", comments: 3, labels: ["bug", "p1"] },
				},
			})
			const largeInput = {
				...issue,
				body: { issue: { title: "x".repeat(MAX_AUTOMATION_DECISION_INPUT_BYTES) } },
			}
			const largePreview = yield* walkGraph(graph, () => largeInput, answering([]))
			expect(largePreview).toMatchObject({
				kind: "waiting",
				action: { type: "tool", node: "notify", name: "notify", arguments: null },
			})
		}),
	)

	it.effect(
		"checks rendered resource inputs in selected Preview without dispatching resources",
		() =>
			Effect.gen(function* () {
				const graph = {
					start: "read",
					nodes: {
						read: {
							type: "file",
							action: "read",
							file_id: "{{trigger.body.file_id}}",
							then: { out: "files", error: null },
						},
						files: {
							type: "each",
							items: "{{trigger.body.items}}",
							do: { type: "file", action: "read", file_id: "{{trigger.item.file_id}}" },
							then: { out: "done", error: null },
						},
						done: { type: "end" },
					},
				} as const satisfies AutomationGraph
				const effects: AutomationEffects<never> = {
					startStep: () => Effect.die("Preview must not start a durable step"),
					finishStep: () => Effect.die("Preview must not record a durable step"),
					code: () => Effect.die("Unexpected script"),
					http: () => Effect.die("Unexpected HTTP request"),
					tool: () => Effect.die("Unexpected tool call"),
					agent: () => Effect.die("Unexpected Agent"),
					wait: () => Effect.die("Unexpected wait"),
					child: () => Effect.die("Unexpected child run"),
					parallelFork: () => Effect.die("Unexpected parallel branches"),
					resource: () => Effect.die("Preview must not dispatch a resource action"),
				}
				const preview = (node: string, body: typeof issue.body) =>
					walkGraph(graph, () => ({ ...issue, body }), answering([]), effects, false, undefined, {
						node,
						inputs: [],
					})
				expect(yield* preview("read", { file_id: "file_report" })).toMatchObject({
					kind: "waiting",
					steps: [{ node: "read", type: "file", exit: null }],
				})
				expect(yield* preview("read", {})).toMatchObject({
					kind: "failed",
					error_type: "workflow_resource_input_invalid",
					steps: [{ node: "read", type: "file", exit: "error" }],
				})
				expect(yield* preview("files", { items: [{ file_id: "file_report" }] })).toMatchObject({
					kind: "waiting",
					steps: [{ node: "files", type: "each", exit: null }],
				})
				expect(
					yield* preview("files", {
						items: [{ file_id: "file_report" }, {}],
					}),
				).toMatchObject({
					kind: "failed",
					error_type: "workflow_resource_input_invalid",
					message:
						"Item 2: The step's file_id came out empty or invalid. Check the values it inserts.",
					steps: [{ node: "files", type: "each", exit: "error" }],
				})
			}),
	)

	it.effect("pauses Preview at a join that will run two named child branches", () =>
		Effect.gen(function* () {
			const graph = Option.getOrThrow(
				decodeGraph(
					JSON.stringify({
						start: "review",
						nodes: {
							review: {
								type: "parallel",
								branches: {
									billing: { automation_id: "auto_billing", input: { event: "{{trigger.event}}" } },
									support: { automation_id: "auto_support" },
								},
								then: { out: "done", error: null },
							},
							done: { type: "end", result: "{{nodes.review.output.billing.result}}" },
						},
					}),
				),
			)
			expect(graphProblems(graph)).toEqual([])
			const preview = yield* walkGraph(graph, () => issue, answering([]))
			expect(preview).toEqual({
				kind: "waiting",
				steps: [{ node: "review", type: "parallel", exit: null }],
			})
		}),
	)
	it("accepts child runs in each and keeps their delegations sequential", () => {
		const graph = (concurrency: number) =>
			Option.getOrThrow(
				decodeGraph(
					JSON.stringify({
						start: "delegate",
						nodes: {
							delegate: {
								type: "each",
								items: "{{trigger.body.items}}",
								concurrency,
								do: {
									type: "run",
									automation_id: "auto_child",
									input: { item: "{{trigger.item}}" },
								},
								then: { out: "done", error: null },
							},
							done: { type: "end" },
						},
					}),
				),
			)
		expect(graphProblems(graph(1))).toEqual([])
		expect(graphProblems(graph(2))).toContain("delegate: run each child with a concurrency of 1.")
	})
	it("keeps an explicit Artifact source and revision prompt on Agent criteria", () => {
		const source = {
			type: "artifact",
			artifact_id: "art_report",
			path: "draft.md",
			revision_prompt: "Revise draft.md in the report Artifact.",
		}
		const graph = Option.getOrThrow(
			decodeGraph(
				JSON.stringify({
					start: "draft",
					nodes: {
						draft: {
							type: "agent",
							criteria: {
								checks: [{ name: "clear", ask: "Does the draft identify the action?" }],
								source,
							},
							then: { done: "end", error: null, needs_action: null, not_met: null },
						},
						end: { type: "end" },
					},
				}),
			),
		)
		expect(graph.nodes.draft).toMatchObject({ criteria: { source } })
		expect(graphProblems(graph)).toEqual([])
	})
	it.effect("pauses Preview before calling a model step", () =>
		Effect.gen(function* () {
			const graph = {
				start: "extract",
				nodes: {
					extract: {
						type: "model",
						model: "openai/gpt-4o-mini",
						provider_credential_id: "pcrd_" + "0".repeat(32),
						prompt: "Extract the title from {{trigger.body.issue.title}}",
						output_schema: {
							type: "object",
							properties: { title: { type: "string" } },
							required: ["title"],
							additionalProperties: false,
						},
						then: { out: "done", error: null },
					},
					done: { type: "end", result: "{{nodes.extract.output.title}}" },
				},
			}
			const decoded = decodeGraph(JSON.stringify(graph))
			expect(decoded._tag).toBe("Some")
			const preview = yield* walkGraph(Option.getOrThrow(decoded), () => issue, answering([]))
			expect(preview).toEqual({
				kind: "waiting",
				steps: [{ node: "extract", type: "model", exit: null }],
			})
		}),
	)
	it("accepts resource actions inside each and serializes use of Session cursors", () => {
		const graph = (action: unknown, concurrency = 1) =>
			Option.getOrThrow(
				decodeGraph(
					JSON.stringify({
						start: "read",
						nodes: {
							read: {
								type: "each",
								items: "{{trigger.body.items}}",
								concurrency,
								do: action,
								then: { out: "done", error: null },
							},
							done: { type: "end" },
						},
					}),
				),
			)
		expect(
			graphProblems(
				graph(
					{
						type: "memory",
						action: "read",
						memory_store_id: "mst_notes",
						path: "{{trigger.item.path}}",
					},
					2,
				),
			),
		).toEqual([])
		expect(
			graphProblems(graph({ type: "sessions", agent_id: "{{trigger.item.id}}", limit: 3 })),
		).toEqual([])
		expect(
			graphProblems(graph({ type: "sessions", agent_id: "agent_support", limit: 3 }, 2)),
		).toContain("read: list Sessions with a concurrency of 1 to advance their cursor in order.")
	})
	it("validates named servers used by tool nodes and script tools", () => {
		const url = "connection:tracker"
		const credential = { vault_id: "vlt_tracker", credential_id: "vcrd_tracker" }
		const target = { type: "mcp", url, name: "list_issues" } as const
		const nodes = {
			check: {
				type: "tool",
				target,
				...credential,
				arguments: {},
				then: { out: "script", error: null },
			},
			script: {
				type: "code",
				script: "return await tools.list({})",
				tools: { list: { target, ...credential } },
				then: { out: "done", error: null },
			},
			done: { type: "end" },
		} as const
		const graph = { start: "check", nodes }
		expect(graphProblems(graph)).toEqual([
			'check: declare the connection "tracker".',
			'script.list: declare the connection "tracker".',
		])
		const connected = { ...graph, connections: { tracker: "https://tools.example.com/mcp" } }
		expect(graphProblems(connected)).toEqual([])
		expect(Option.getOrUndefined(decodeGraph(encodeGraph(connected)))).toEqual(connected)
	})
	it("accepts Memory, File, Artifact, Session listing and message steps with explicit exits", () => {
		const graph = {
			start: "memory",
			nodes: {
				memory: {
					type: "memory",
					action: "read",
					memory_store_id: "mst_lessons",
					path: "/lessons.md",
					then: { out: "file", missing: null, error: null },
				},
				file: {
					type: "file",
					action: "write",
					name: "notes.txt",
					mime_type: "text/plain",
					content: "{{nodes.memory.output.content}}",
					then: { out: "artifact", error: null },
				},
				artifact: {
					type: "artifact",
					action: "read",
					artifact_id: "art_skill",
					path: "SKILL.md",
					then: { out: "sessions", missing: null, error: null },
				},
				sessions: {
					type: "sessions",
					agent_id: "agent_support",
					limit: 10,
					then: { out: "message", none: null, error: null },
				},
				message: {
					type: "message",
					session_id: "{{nodes.sessions.output.sessions.0.id}}",
					text: "Review the file.",
					then: { out: "done", error: null },
				},
				done: { type: "end", result: "Saved" },
			},
		}
		const decoded = decodeGraph(JSON.stringify(graph))
		expect(Option.isSome(decoded)).toBe(true)
		expect(Option.map(decoded, (value) => graphProblems(value))).toEqual(Option.some([]))
	})

	it.each([
		["report.md", "text/markdown; charset=utf-8", []],
		["{{trigger.name}}", "{{trigger.type}}", []],
		[
			"report.md",
			"# Report",
			["report: use a text content type, such as text/markdown or application/json."],
		],
		[
			"report.png",
			"image/png",
			["report: use a text content type, such as text/markdown or application/json."],
		],
		["reports/today.md", "text/markdown", ["report: use a file name without a folder."]],
	])(
		"checks the literal name and content type of a file step: %s as %s",
		(name, mime_type, expected) => {
			const graph = {
				start: "report",
				nodes: {
					report: {
						type: "file",
						action: "write",
						name,
						mime_type,
						content: "# Report",
						then: { out: "done", error: null },
					},
					done: { type: "end" },
				},
			}
			const decoded = Option.getOrThrow(decodeGraph(JSON.stringify(graph)))
			expect(graphProblems(decoded)).toEqual(expected)
		},
	)

	it("reports invalid literal resource paths and hashes on the step", () => {
		const graph = {
			start: "memory",
			nodes: {
				memory: {
					type: "memory",
					action: "write",
					memory_store_id: "mst_notes",
					path: "notes.md",
					content: "Updated notes",
					precondition: { type: "content_sha256", content_sha256: "abc" },
					then: { out: "artifact", conflict: null, error: null },
				},
				artifact: {
					type: "artifact",
					action: "read",
					artifact_id: "art_skill",
					path: "../SKILL.md",
					then: { out: "done", missing: null, error: null },
				},
				done: { type: "end" },
			},
		}
		const decoded = Option.getOrThrow(decodeGraph(JSON.stringify(graph)))
		expect(graphProblems(decoded)).toEqual([
			"memory: use an absolute Memory path.",
			"memory: use a SHA-256 content checksum.",
			"artifact: use a path relative to the Artifact root.",
		])
	})

	it("takes a number or a template as the version an Artifact save expects", () => {
		const problems = (expected_version: unknown) => {
			const graph = {
				start: "read",
				nodes: {
					read: {
						type: "artifact",
						action: "read",
						artifact_id: "art_report",
						path: "report.md",
						then: { out: "save", missing: null, error: null },
					},
					save: {
						type: "artifact",
						action: "save",
						artifact_id: "art_report",
						expected_version,
						files: [{ path: "report.md", content: "Today" }],
						then: { out: null, conflict: null, error: null },
					},
				},
			}
			return Option.map(decodeGraph(JSON.stringify(graph)), (decoded) => {
				expect(JSON.parse(encodeGraph(decoded) ?? "")).toEqual(graph)
				return graphProblems(decoded)
			})
		}
		expect(problems(3)).toEqual(Option.some([]))
		expect(problems("{{nodes.read.output.version}}")).toEqual(Option.some([]))
		expect(problems("latest")).toEqual(
			Option.some([
				"save: use a whole number as the expected version, or a template that resolves to one.",
			]),
		)
		expect(Option.getOrThrow(problems("{{nodes.gone.output.version}}"))).not.toEqual([])
		expect(problems(0)).toEqual(Option.none())
		expect(problems(1.5)).toEqual(Option.none())

		expect([1, "12"].map(expectedArtifactVersion)).toEqual([1, 12])
		for (const value of ["", "0", "-1", "1.5", "1e3", "01", " 2", "latest", '{"version":2}']) {
			expect(expectedArtifactVersion(value)).toBeUndefined()
		}
	})

	it("reads the trigger only for templated starting messages and keeps the message limit", () => {
		let contextReads = 0
		const context = () => {
			contextReads += 1
			return issue
		}
		expect(renderStartingMessage("Review the issue.", context, [])).toEqual({
			ok: true,
			text: "Review the issue.",
		})
		expect(contextReads).toBe(0)
		expect(renderStartingMessage("Review {{trigger.body.issue.title}}.", context, [])).toEqual({
			ok: true,
			text: "Review Crash on launch.",
		})
		expect(contextReads).toBe(1)
		expect(renderStartingMessage("Use {{placeholder}} verbatim.", context, [])).toEqual({
			ok: true,
			text: "Use {{placeholder}} verbatim.",
		})
		expect(renderStartingMessage("{{trigger.body.issue.missing}}", context, [])).toMatchObject({
			ok: false,
			error_type: "prompt_empty",
		})
		const limit = "😀".repeat(MAX_MESSAGE_TEXT_LENGTH / 2)
		expect(renderStartingMessage(limit, context, []).ok).toBe(true)
		expect(renderStartingMessage(`${limit}x`, context, [])).toMatchObject({
			ok: false,
			error_type: "prompt_too_long",
			message:
				"The rendered starting message has 16385 characters, more than the 16384 a message may have. Shorten the step's prompt or the values it inserts.",
		})
	})

	it("reads the default graph as the automation's agent alone", () => {
		expect(graphProblems(DEFAULT_GRAPH)).toEqual([])
		expect(Option.getOrNull(decodeGraph(encodeGraph(gated)))).toEqual(gated)
	})

	it.effect("only follows a graph step declared in the workflow", () =>
		Effect.gen(function* () {
			const context = () => issue
			const ask = () => Effect.die("An absent step cannot ask a question.")
			const missing = yield* walkGraph({ ...DEFAULT_GRAPH, start: "constructor" }, context, ask)
			expect(missing).toMatchObject({ kind: "failed", error_type: "graph_unusable", steps: [] })

			const declared = { start: "constructor", nodes: { constructor: { type: "end" as const } } }
			const finished = yield* walkGraph(declared, context, ask)
			expect(finished).toEqual({
				kind: "completed",
				steps: [{ node: "constructor", type: "end", exit: null }],
			})
		}),
	)

	it("renders references to the delivery, and leaves a missing one empty", () => {
		expect(renderTemplate("{{trigger.source}}/{{ trigger.event }}", issue)).toBe(
			"github/issues.opened",
		)
		expect(renderTemplate("Title: {{trigger.body.issue.title}}", issue)).toBe(
			"Title: Crash on launch",
		)
		expect(renderTemplate("{{trigger.body.issue.labels.1}}", issue)).toBe("p1")
		expect(renderTemplate("{{trigger.body.issue}}", issue)).toBe(
			'{"title":"Crash on launch","comments":3,"labels":["bug","p1"]}',
		)
		expect(renderTemplate("[{{trigger.body.missing.deeper}}]", issue)).toBe("[]")
		expect(renderTemplate("{{trigger.body.__proto__}}", issue)).toBe("")
	})

	it("keeps a body that is not JSON as text", () => {
		const plain = triggerContext({
			trigger: "manual",
			scheduled_at: null,
			delivery: { source: "webhook", body: "hello" },
		})
		expect(renderTemplate("{{trigger.body}}", plain)).toBe("hello")
		expect(renderTemplate("{{trigger.event}}", plain)).toBe("")
	})

	it("compares text, numbers, lists and presence", () => {
		const holds = (
			value: string,
			op: "equals" | "contains" | "exists" | "gte" | "lt",
			to?: string | number,
		) => conditionHolds({ all: [{ value, op, ...(to === undefined ? {} : { to }) }] }, issue)
		expect(holds("{{trigger.body.issue.comments}}", "equals", 3)).toBe(true)
		expect(holds("{{trigger.body.issue.comments}}", "gte", 3)).toBe(true)
		expect(holds("{{trigger.body.issue.comments}}", "lt", "3")).toBe(false)
		expect(holds("{{trigger.body.issue.title}}", "gte", 1)).toBe(false)
		expect(holds("{{trigger.body.issue.labels}}", "contains", "p1")).toBe(true)
		expect(holds("{{trigger.body.issue.title}}", "contains", "crash")).toBe(false)
		expect(holds("{{trigger.body.issue.assignee}}", "exists")).toBe(false)
		expect(holds("{{trigger.body.issue.title}}", "exists")).toBe(true)
		expect(
			conditionHolds(
				{
					any: [
						{ value: "{{trigger.event}}", op: "equals", to: "issues.closed" },
						{ value: "{{trigger.source}}", op: "equals", to: "github" },
					],
				},
				issue,
			),
		).toBe(true)
	})

	it("answers only outside the unsure band", () => {
		expect(decideExit(yesNo, [0.7])).toBe("yes")
		expect(decideExit(yesNo, [0.69])).toBe("unsure")
		expect(decideExit(yesNo, [0.31])).toBe("unsure")
		expect(decideExit(yesNo, [0.3])).toBe("no")
		expect(decideExit({ ...yesNo, sure_at: 0.5 }, [0.5])).toBe("yes")
		expect(decideExit({ ...yesNo, sure_at: 0.5 }, [0.49])).toBe("no")
		const choose: AutomationQuestion = {
			type: "choose",
			ask: "Which team?",
			options: { billing: "Money", bugs: "Defects", other: "Anything else" },
		}
		expect(decideExit(choose, [0.1, 0.8, 0.1])).toBe("bugs")
		expect(decideExit(choose, [0.4, 0.35, 0.25])).toBe("unsure")
		expect(decideExit({ ...choose, sure_at: 0.4 }, [0.4, 0.35, 0.25])).toBe("billing")
		const score: AutomationQuestion = {
			type: "score",
			ask: "How urgent?",
			levels: ["Not urgent", "Soon", "Now"],
			pass_at: 1,
		}
		expect(decideExit(score, [0.1, 0.5, 0.4])).toBe("pass")
		expect(decideExit(score, [0.8, 0.15, 0.05])).toBe("fail")
		expect(decideExit(score, [0.5, 0.3, 0.2])).toBe("unsure")
	})

	it.effect(
		"follows a confident yes and an unsure answer to the agent, and ends on a confident no",
		() =>
			Effect.gen(function* () {
				const yes = yield* walkGraph(gated, () => issue, answering([0.93]))
				expect(yes.kind).toBe("agent")
				expect(yes.steps).toEqual([
					{ node: "opened", type: "if", exit: "case_1" },
					{
						node: "worth",
						type: "decide",
						exit: "yes",
						probabilities: { yes: 0.93, no: 1 - 0.93 },
						probability: 0.93,
						input_tokens: 14,
					},
					{ node: "agent", type: "agent", exit: null },
				])
				const unsure = yield* walkGraph(gated, () => issue, answering([0.5]))
				expect(unsure.kind).toBe("agent")
				expect(unsure.steps[1]?.exit).toBe("unsure")
				const no = yield* walkGraph(gated, () => issue, answering([0.02]))
				expect(no.kind).toBe("ended")
				expect(no.steps.map((step) => step.exit)).toEqual(["case_1", "no"])
			}),
	)

	it.effect("asks nothing when a condition already ends the run", () =>
		Effect.gen(function* () {
			let asked = 0
			const closed = triggerContext({
				trigger: "manual",
				scheduled_at: null,
				delivery: { source: "github", event: "issues.closed", body: '{"action":"closed"}' },
			})
			const outcome = yield* walkGraph(
				gated,
				() => closed,
				() =>
					Effect.sync(() => {
						asked += 1
						return { probabilities: [1] }
					}),
			)
			expect(outcome).toEqual({
				kind: "ended",
				steps: [{ node: "opened", type: "if", exit: "else" }],
			})
			expect(asked).toBe(0)
		}),
	)

	it.effect("fails the run when the model cannot answer, unless the error exit is wired", () =>
		Effect.gen(function* () {
			const refusal = {
				error_type: "judgment_unavailable",
				message: "No key.",
				unrecoverable: true,
			}
			const failed = yield* walkGraph(
				gated,
				() => issue,
				() => Effect.fail(refusal),
			)
			expect(failed).toMatchObject({ kind: "failed", ...refusal })
			const worth = gated.nodes["worth"]
			if (worth?.type !== "decide") {
				throw new Error("The fixture lost its decide node.")
			}
			const tolerant: AutomationGraph = {
				...gated,
				nodes: { ...gated.nodes, worth: { ...worth, then: { ...worth.then, error: "agent" } } },
			}
			const routed = yield* walkGraph(
				tolerant,
				() => issue,
				() => Effect.fail(refusal),
			)
			expect(routed.kind).toBe("agent")
			expect(routed.steps[1]).toEqual({
				node: "worth",
				type: "decide",
				exit: "error",
				error: { type: refusal.error_type, message: refusal.message },
			})
			const misfit = yield* walkGraph(gated, () => issue, answering([0.5, 0.5]))
			expect(misfit).toMatchObject({ kind: "failed", error_type: "judgment_invalid" })
		}),
	)

	it("refuses graphs that cannot be followed", () => {
		const problems = (nodes: AutomationGraph["nodes"], start = "agent") =>
			graphProblems({ start, nodes })
		expect(problems({ agent: { type: "agent" } }, "missing")).toEqual([
			'start names "missing", which is not a node.',
		])
		expect(
			problems(
				{
					gate: {
						type: "decide",
						input: "{{trigger.body}}",
						question: yesNo,
						then: { yes: "agent", no: null },
					},
					agent: { type: "agent" },
				},
				"gate",
			),
		).toEqual(['gate: wire the "unsure" exit in "then".'])
		expect(
			problems(
				{
					gate: {
						type: "decide",
						input: "{{body}}",
						question: yesNo,
						then: { yes: "agent", no: "nowhere", unsure: null, maybe: null },
					},
					agent: { type: "agent" },
				},
				"gate",
			),
		).toEqual([
			'gate: "nowhere" is not a node.',
			"gate: use {{trigger.…}} (the item of an each, batch or transform step is {{trigger.item}}), {{nodes.<id>.answer}}, {{nodes.<id>.probability}} or {{nodes.<id>.output}}.",
			'gate: "maybe" is not an exit of this question.',
		])
		expect(
			problems(
				{
					a: {
						type: "if",
						cases: [{ when: { all: [{ value: "x", op: "exists" }] }, then: "b" }],
						else: null,
					},
					b: {
						type: "if",
						cases: [{ when: { all: [{ value: "x", op: "exists" }] }, then: "a" }],
						else: "agent",
					},
					agent: { type: "agent" },
				},
				"a",
			),
		).toEqual([
			'A node cannot lead back to itself. To repeat steps, lead back from the exit that "repeat" names on an if or decide node.',
		])
		expect(problems({ agent: { type: "agent" }, spare: { type: "agent" } })).toEqual([
			"spare: nothing leads to this node.",
		])
		expect(
			problems(
				{
					only: {
						type: "if",
						cases: [{ when: { all: [{ value: "x", op: "gt", to: "many" }] }, then: null }],
						else: null,
					},
				},
				"only",
			),
		).toEqual(['only: gt needs a number in "to".'])
		expect(
			problems(
				{
					only: {
						type: "if",
						cases: [{ when: { all: [{ value: "x", op: "exists" }] }, then: null }],
						else: null,
					},
				},
				"only",
			),
		).toEqual([])
	})
})

it("names the Agent node that cannot resolve its defaults", () => {
	const noDefaults = { agent_id: null, environment_id: null }
	const missing = { start: "delegate", nodes: { delegate: { type: "agent" } } } as const
	const problems = graphProblems(missing, undefined, noDefaults)
	const cleared = { agent_id: "", environment_id: "" }
	expect(graphProblems(missing, "", cleared)).toEqual(problems)
	expect(
		graphProblems(
			{ start: "delegate", nodes: { delegate: { type: "agent" } } },
			undefined,
			noDefaults,
		),
	).toEqual([
		"delegate: choose an Agent for this node or set a default Agent.",
		"delegate: choose an Environment for this node, or set the automation's default Environment (environment_id). An automation does not use the workspace's default Environment.",
		"delegate: write a prompt for this node or set a default prompt.",
	])
	expect(
		graphProblems(
			{
				start: "delegate",
				nodes: {
					delegate: {
						type: "agent",
						agent: { type: "agent", id: "agent_fixture", version: 1 },
						environment_id: "env_fixture",
						prompt: "Review the delivery.",
					},
				},
			},
			undefined,
			noDefaults,
		),
	).toEqual([])
})

it("bounds tool-free script deadlines and total calls in a repeated script step", () => {
	const step = {
		type: "code" as const,
		script: "return true",
		timeout: 60,
		then: { out: "done", error: null },
	}
	const done = { type: "end" as const }
	expect(graphProblems({ start: "script", nodes: { script: step, done } })).toEqual([
		"script: set a script timeout of at most 30 seconds or declare a script tool.",
	])
	const script = {
		...step,
		tools: {
			probe: {
				target: { type: "mcp" as const, url: "https://tools.example.com/mcp", name: "probe" },
				vault_id: "vault_fixture",
				credential_id: "cred_fixture",
			},
		},
	}
	expect(graphProblems({ start: "script", nodes: { script, done } })).toEqual([])
	const { then: _exits, ...action } = script
	const each = {
		type: "each" as const,
		do: { ...action, max_calls: 16 },
		items: "{{trigger.body.items}}",
		then: { out: "done", error: null },
	}
	expect(graphProblems({ start: "each", nodes: { each, done } })).toEqual([
		"each: lower the item limit or the per-script call limit to allow at most 400 calls in the step.",
	])
	expect(
		graphProblems({ start: "each", nodes: { each: { ...each, max_items: 25 }, done } }),
	).toEqual([])
})

it("allows retry settings only on actions that can be repeated", () => {
	const retry = { max_attempts: 3, backoff_seconds: 1 }
	const then = { out: null, error: null }
	const http = { type: "http" as const, url: "https://example.com/status", retry, then }
	const target = { type: "mcp" as const, url: "https://example.com/mcp", name: "read_status" }
	const credential = { target, vault_id: "vlt_fixture", credential_id: "vcrd_fixture" }
	const tool = { type: "tool" as const, ...credential, arguments: {}, retry, then }
	const script = {
		type: "code" as const,
		tools: { read: { ...credential, retry } },
		script: "return await tools.read({})",
		then,
	}
	expect(graphProblems({ start: "read", nodes: { read: { ...http, method: "GET" } } })).toEqual([])
	expect(graphProblems({ start: "read", nodes: { read: { ...http, method: "POST" } } })).toEqual([
		"read: only GET and HEAD requests can retry.",
	])
	expect(graphProblems({ start: "read", nodes: { read: tool } })).toEqual([
		"read: declare the tool idempotent before enabling retries.",
	])
	expect(graphProblems({ start: "read", nodes: { read: script } })).toEqual([
		"read: declare the script tool read idempotent before enabling retries.",
	])
	const repeatable = { ...script, tools: { read: { ...credential, retry, idempotent: true } } }
	expect(graphProblems({ start: "read", nodes: { read: repeatable } })).toEqual([])
})

it.effect(
	"names the method and the written host of a failed HTTP step, never a rendered part",
	() =>
		Effect.gen(function* () {
			const secret = "s3cret"
			const failWith = (message: string) =>
				Effect.fail({ error_type: "http_status_refused", message, unrecoverable: false })
			const messageFor = Effect.fnUntraced(function* (url: string) {
				const outcome = yield* walkGraph(
					{
						start: "call",
						nodes: { call: { type: "http", method: "GET", url, then: { out: null, error: null } } },
					},
					() =>
						triggerContext({
							trigger: "manual",
							scheduled_at: null,
							delivery: { source: "manual", body: JSON.stringify({ secret, path: "/a@b" }) },
						}),
					() => Effect.die("no question is asked"),
					{
						startStep: () => Effect.succeed({ at: 0, stop: null }),
						finishStep: (_position, _startedAt, step) => Effect.succeed(step),
						code: () => Effect.die("Unexpected script step"),
						http: () => failWith("The server returned HTTP 404."),
						tool: () => Effect.die("Unexpected tool step"),
						agent: () => Effect.die("Unexpected Agent step"),
						wait: () => Effect.die("Unexpected wait"),
						child: () => Effect.die("Unexpected child Automation"),
						parallelFork: () => Effect.die("Unexpected parallel branches"),
					},
				)
				return outcome.kind === "failed" ? outcome.message : outcome.kind
			})
			const named = "The server returned HTTP 404. The request was GET api.example.com."
			for (const url of [
				"https://api.example.com/hooks/s3cret?key=s3cret#s3cret",
				"https://api.example.com/{{trigger.body.secret}}",
				"https://api.example.com?key={{trigger.body.secret}}",
				"https://user:s3cret@api.example.com/orders",
			]) {
				expect(yield* messageFor(url), url).toBe(named)
			}
			for (const url of [
				"{{trigger.body.secret}}",
				"https://{{trigger.body.secret}}.example.com/orders",
				"https://api.example.com{{trigger.body.path}}",
				"https://s3cret:{{trigger.body.secret}}@api.example.com/orders",
				"https://s3cret{{trigger.body.path}}",
				"https://api.example.com:84{{trigger.body.path}}",
				"https://api.example.com:0{{trigger.body.path}}",
				"https://s3cret:0{{trigger.body.secret}}@api.example.com/",
				"not a url",
			]) {
				expect(yield* messageFor(url), url).toBe("The server returned HTTP 404.")
			}
		}),
)
