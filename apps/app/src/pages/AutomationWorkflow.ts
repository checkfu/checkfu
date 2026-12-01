import { automationGraphYaml, parseAutomationGraph } from "@checkfu/authoring/document"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import {
	AutomationGraph as AutomationGraphCodec,
	AutomationNode as AutomationNodeCodec,
	AutomationRunStep,
	DEFAULT_AUTOMATION_GRAPH,
	MAX_AUTOMATION_NODES,
} from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { ApiError, checkfu, errorMessage } from "../api.ts"
import { GetAutomation } from "../effect-ui/AutomationReads.ts"
import { AgentCredentials } from "../effect-ui/AgentData.ts"
import { valueOf } from "../effect-ui/query-result.ts"
import type { CredentialChoice } from "../model-provider-credentials.ts"
import { automationWorkflowMap } from "./AutomationWorkflowMap.ts"
import { workflowRecipeIds, workflowRecipes } from "./AutomationWorkflowRecipes.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	row: { display: "flex", flexWrap: "wrap", gap: space.sm, alignItems: "center" },
	node: {
		display: "flex",
		flexDirection: "column",
		gap: space.sm,
		borderInlineStartWidth: 2,
		borderInlineStartStyle: "solid",
		borderInlineStartColor: color.border,
		paddingInlineStart: space.lg,
	},
	source: { fontFamily: font.mono, minHeight: "8rem" },
	detail: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
	bar: { width: "8rem", height: "0.6rem", borderRadius: radius.lg },
})

const Sample = Schema.Struct({
	source: Schema.optionalKey(Schema.String),
	event: Schema.optionalKey(Schema.String),
	body: Schema.Json,
})
const Run = Schema.Struct({ id: Schema.String, run: Schema.Finite })
const AutomationGraph = Schema.toEncoded(AutomationGraphCodec)
const AutomationNode = Schema.toEncoded(AutomationNodeCodec)
const Outcome = Schema.Struct({
	verdict: Schema.Literals(["agent", "ended", "failed", "waiting", "completed", "cancelled"]),
	steps: Schema.Array(AutomationRunStep),
	text: Schema.NullOr(Schema.String),
	result: Schema.optionalKey(Schema.String),
	error: Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
})
const Action = Schema.Literals(["save", "test", "useYaml"])
const Message = UiSchema.TaggedEnum({
	Open: {},
	Close: {},
	ShowYaml: {},
	Recipe: { id: Schema.Literals(workflowRecipeIds) },
	ToggleMap: {},
	SelectNode: { node: Schema.String },
	Yaml: { text: Schema.String },
	Sample: { text: Schema.String },
	Prompt: { text: Schema.String },
	Add: { kind: Schema.Literals(["if", "decide"]) },
	Replace: { id: Schema.String, node: AutomationNode },
	Remove: { id: Schema.String },
	Reference: { reference: Schema.String },
	Submit: { action: Action },
	Loaded: { source: Sample },
	Load: { run: Schema.String },
	Tested: { result: Outcome },
	Decoded: { graph: AutomationGraph },
	Saved: { graph: AutomationGraph, prompt: Schema.String, revision: Schema.Finite },
	Failed: { error: Schema.String },
})
type Message = typeof Message.Type
type Graph = typeof AutomationGraph.Type
type Node = typeof AutomationNode.Type

class Submit extends Command.Service<Submit>()("dashboard/SubmitAutomationWorkflow", {
	args: {
		action: Action,
		id: Schema.String,
		revision: Schema.Finite,
		graph: AutomationGraph,
		yaml: Schema.NullOr(Schema.String),
		prompt: Schema.String,
		savedPrompt: Schema.String,
		trigger: Sample,
	},
	success: Message,
	invalidates: ({ id, action }) => (action === "save" ? [GetAutomation.entry({ id })] : []),
}) {
	static readonly layer = this.toLayer(
		({ action, id, revision, graph, yaml, prompt, savedPrompt, trigger }) =>
			Effect.promise(async (signal) => {
				try {
					const config = yaml === null ? graph : parseAutomationGraph(yaml)
					if (action === "useYaml") {
						return Message.Decoded({ graph: config })
					}
					if (action === "test") {
						const result = await checkfu.automations.test(
							{ ...config, text: prompt, trigger },
							signal,
						)
						return Message.Tested({ result })
					}
					const result = await checkfu.automations.update(id, {
						...config,
						revision,
						...(prompt === savedPrompt
							? {}
							: {
									initial_events: [
										{ type: "user.message", content: [{ type: "text", text: prompt }] },
									],
								}),
					})
					return Message.Saved({ graph: config, prompt, revision: result.revision })
				} catch (error) {
					return Message.Failed({ error: errorMessage(error) })
				}
			}),
	)
}

class Load extends Command.Service<Load>()("dashboard/LoadAutomationDelivery", {
	args: { run: Schema.String },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ run }) =>
		Effect.promise(async (signal) => {
			try {
				const delivery = await checkfu.automations.delivery(run, signal)
				return Message.Loaded({
					source: {
						body: delivery.body,
						source: delivery.source,
						...(delivery.event === null ? {} : { event: delivery.event }),
					},
				})
			} catch (error) {
				if (error instanceof ApiError && error.status === 404) {
					return Message.Loaded({ source: { body: null } })
				}
				return Message.Failed({ error: errorMessage(error) })
			}
		}),
	)
}

const targets = (node: Node): ReadonlyArray<string | null> => {
	if (node.type === "end" || (node.type === "agent" && node.then === undefined)) {
		return []
	}
	return node.type === "if"
		? [...node.cases.map((item) => item.then), node.else]
		: Object.values(node.then ?? {})
}

const successor = (node: Node): string | undefined =>
	targets(node).find((target) => target !== null) ?? undefined

const mapTargets = (node: Node) => {
	if ((node.type !== "if" && node.type !== "decide") || node.repeat === undefined) {
		return { targets: [...new Set(targets(node).filter((target) => target !== null))] }
	}
	const branches =
		node.type === "if"
			? [
					...node.cases.map(({ then }, index) => [`case_${index + 1}`, then] as const),
					["else", node.else] as const,
				]
			: Object.entries(node.then)
	const repeat = branches.find(([name]) => name === node.repeat?.exit)?.[1]
	const forward = [
		...branches.filter(([name]) => name !== node.repeat?.exit).map(([, target]) => target),
		node.repeat.exhausted,
	]
	return {
		targets: [...new Set(forward.filter((target) => target !== null))],
		...(repeat === undefined || repeat === null ? {} : { repeat }),
	}
}

const simpleChain = (graph: Graph) => {
	const ids = new Set<string>()
	let id: string | undefined = graph.start
	while (id !== undefined && !ids.has(id)) {
		const node: Node | undefined = graph.nodes[id]
		if (node === undefined || new Set(targets(node).filter((target) => target !== null)).size > 1) {
			return null
		}
		if (
			(node.type === "agent" && Object.keys(node).length > 1) ||
			((node.type === "if" || node.type === "decide") && node.repeat !== undefined) ||
			node.type === "wait" ||
			node.type === "end" ||
			node.type === "http" ||
			node.type === "code" ||
			node.type === "tool" ||
			node.type === "each" ||
			node.type === "run" ||
			node.type === "approve"
		) {
			return null
		}
		if (
			node.type === "if" &&
			(node.cases.length !== 1 || !("all" in (node.cases[0]?.when ?? {})))
		) {
			return null
		}
		if (node.type === "if") {
			const when = node.cases[0]?.when
			if (when === undefined || !("all" in when) || when.all.length !== 1) {
				return null
			}
		}
		if (node.type === "decide" && node.question.type !== "yes_no") {
			return null
		}
		ids.add(id)
		id = successor(node)
	}
	const order = [...ids]
	return id === undefined &&
		order.length === Object.keys(graph.nodes).length &&
		graph.nodes[order.at(-1) ?? ""]?.type === "agent"
		? order
		: null
}

const repoint = (node: Node, previous: string | undefined, next: string): Node => {
	if (
		previous === undefined ||
		node.type === "agent" ||
		node.type === "end" ||
		node.type === "wait" ||
		node.type === "http" ||
		node.type === "code" ||
		node.type === "tool" ||
		node.type === "each" ||
		node.type === "run" ||
		node.type === "approve"
	) {
		return node
	}
	if (node.type === "if") {
		return {
			...node,
			cases: node.cases.map((item) => ({
				...item,
				then: item.then === previous ? next : item.then,
			})),
			else: node.else === previous ? next : node.else,
		}
	}
	return {
		...node,
		then: Object.fromEntries(
			Object.entries(node.then).map(([exit, target]) => [
				exit,
				target === previous ? next : target,
			]),
		),
	}
}

const addStep = (graph: Graph, kind: "if" | "decide"): Graph => {
	if (Object.keys(graph.nodes).length >= MAX_AUTOMATION_NODES) {
		return graph
	}
	const agent = simpleChain(graph)?.at(-1)
	if (agent === undefined) {
		return graph
	}
	let counter = 1
	while (Object.hasOwn(graph.nodes, `${kind}_${counter}`)) {
		counter += 1
	}
	const id = `${kind}_${counter}`
	const node: Node =
		kind === "if"
			? {
					type: "if",
					cases: [
						{
							when: { all: [{ value: "{{trigger.body.action}}", op: "equals", to: "opened" }] },
							then: agent,
						},
					],
					else: null,
				}
			: {
					type: "decide",
					input: "{{trigger.body}}",
					question: { type: "yes_no", ask: "Does this need a maintainer's attention?" },
					then: { yes: agent, no: null, unsure: agent },
				}
	return {
		start: graph.start === agent ? id : graph.start,
		nodes: Object.fromEntries([
			...Object.entries(graph.nodes).map(
				([name, existing]) => [name, repoint(existing, agent, id)] as const,
			),
			[id, node],
		]),
	}
}

const removeStep = (graph: Graph, id: string): Graph => {
	const node = graph.nodes[id]
	const next = node === undefined ? undefined : successor(node)
	return next === undefined
		? graph
		: {
				start: graph.start === id ? next : graph.start,
				nodes: Object.fromEntries(
					Object.entries(graph.nodes)
						.filter(([name]) => name !== id)
						.map(([name, existing]) => [name, repoint(existing, id, next)]),
				),
			}
}

const triggerPaths = (root: Schema.Json) => {
	const paths: Array<string> = []
	const add = (path: string, value: Schema.Json, depth: number) => {
		if (paths.length >= 60) {
			return
		}
		paths.push(path)
		if (depth >= 8 || typeof value !== "object" || value === null) {
			return
		}
		for (const [key, child] of Object.entries<Schema.Json>(value).slice(0, 60 - paths.length)) {
			if (/^[a-zA-Z0-9_-]+$/u.test(key)) {
				add(`${path}.${key}`, child, depth + 1)
			}
		}
	}
	add("trigger.body", root, 0)
	return paths
}

const decodeSample = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))
const parseSample = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })
const previewLabel: Record<typeof Outcome.Type.verdict, string> = {
	agent: "Would start agent",
	ended: "Would skip",
	failed: "Would fail",
	waiting: "Would wait",
	completed: "Would complete",
	cancelled: "Cancelled",
}

export function automationTrace<M>(h: Html.H<M>, steps: ReadonlyArray<AutomationRunStep>) {
	return h.ol.attrs(sx(styles.stack)).children(
		steps.map((step, index) =>
			h.li
				.key(`${step.node}-${index}`)
				.attrs(sx(styles.node))
				.children(
					h.span.children(
						h.strong.children(step.node),
						` · ${step.exit ?? step.type}${step.visit === undefined ? "" : ` · Visit ${step.visit}`}`,
					),
					step.repeat === undefined
						? null
						: h.small
								.attrs(sx(ui.muted))
								.children(
									step.repeat.exhausted ? "Repeat limit reached" : `Repeat ${step.repeat.attempt}`,
								),
					step.session_id === undefined
						? null
						: h.a
								.attr("href", `/sessions/${encodeURIComponent(step.session_id)}`)
								.attrs(sx(ui.underlined))
								.children("Open session"),
					step.error === undefined ? null : h.span.children(step.error.message),
					...(step.criteria ?? []).map(({ attempt, checks }) =>
						h.div
							.key(String(attempt))
							.children(
								h.strong.children(`Attempt ${attempt}`),
								h.ul.children(
									Object.entries(checks).map(([name, check]) =>
										h.li
											.key(name)
											.children(
												`${name} · ${check.answer} · ${percent.format(check.probability)} yes`,
											),
									),
								),
							),
					),
					step.guard === undefined
						? null
						: h.span.children(
								`Guard: ${step.guard.answer}${step.guard.approval === undefined ? "" : ` · ${step.guard.approval}`}`,
							),
					...Object.entries(step.probabilities ?? step.guard?.probabilities ?? {}).map(
						([option, confidence]) =>
							h.div
								.key(option)
								.attrs(sx(styles.row))
								.children(
									h.progress.attrs({
										value: String(confidence),
										max: "1",
										"aria-label": `${option} probability`,
										...sx(styles.bar),
									}),
									h.span.children(`${option} ${percent.format(confidence)}`),
								),
					),
					step.input_tokens === undefined
						? null
						: h.small.attrs(sx(ui.muted)).children(`${step.input_tokens} input tokens`),
					step.started_at === undefined || step.finished_at === undefined
						? null
						: h.small
								.attrs(sx(ui.muted))
								.children(`${((step.finished_at - step.started_at) / 1000).toFixed(2)} s`),
				),
		),
	)
}

function stepFields(
	h: Html.H<Message>,
	id: string,
	node: Node,
	credentials: ReadonlyArray<CredentialChoice>,
) {
	const next = successor(node)
	const update = (changed: Node) => Message.Replace({ id, node: changed })
	const exit = (
		label: string,
		target: string | null | undefined,
		replace: (target: string | null) => Message,
	) =>
		Field(h, { id: `workflow-${id}-${label}`, label }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(target === null || target === undefined ? "stop" : "next")
				.disabled(next === undefined)
				.on("change", ({ value }) => replace(value === "next" ? (next ?? null) : null))
				.children(
					h.option.attr("value", "next").children("Continue"),
					h.option.attr("value", "stop").children("Stop"),
				),
		])
	if (node.type === "decide" && node.question.type === "yes_no") {
		return [
			Field(h, { id: `workflow-${id}-ask`, label: "Question" }, (attrs) => [
				Input(h)
					.attrs(attrs)
					.value(node.question.ask)
					.on("input", ({ value }) =>
						update({ ...node, question: { ...node.question, ask: value } }),
					),
			]),
			Field(h, { id: `workflow-${id}-input`, label: "Question input" }, (attrs) => [
				Input(h)
					.attrs(attrs)
					.value(node.input)
					.on("input", ({ value }) => update({ ...node, input: value })),
			]),
			Field(h, { id: `workflow-${id}-credential`, label: "Decision credential" }, (attrs) => [
				Select(h)
					.attrs(attrs)
					.value(node.provider_credential_id ?? "")
					.on("change", ({ value }) => {
						const chosen = credentials.find(({ id }) => id === value)
						const { provider_credential_id: _previous, ...config } = node
						return update(
							chosen === undefined ? config : { ...config, provider_credential_id: chosen.id },
						)
					})
					.children(
						h.option.attr("value", "").children("Deployment key"),
						...(node.provider_credential_id !== undefined &&
						!credentials.some(({ id }) => id === node.provider_credential_id)
							? [
									h.option
										.attr("value", node.provider_credential_id)
										.children("Saved credential unavailable"),
								]
							: []),
						...credentials.map(({ id, display_name }) =>
							h.option.key(id).attr("value", id).children(display_name),
						),
					),
			]),
			h.div
				.attrs(sx(styles.row))
				.children(
					...["yes", "no", "unsure"].map((name) =>
						exit(name, node.then[name], (target) =>
							update({ ...node, then: { ...node.then, [name]: target } }),
						),
					),
				),
		]
	}
	if (node.type === "if") {
		const item = node.cases[0]
		const comparison = item !== undefined && "all" in item.when ? item.when.all[0] : undefined
		if (item !== undefined && comparison !== undefined) {
			const setOperand = (to: typeof comparison.to) => {
				const { to: _previous, ...rest } = comparison
				const updated = to === undefined ? rest : { ...rest, to }
				return update({ ...node, cases: [{ ...item, when: { all: [updated] } }] })
			}
			return [
				Field(h, { id: `workflow-${id}-value`, label: "Compare" }, (attrs) => [
					Input(h)
						.attrs(attrs)
						.value(comparison.value)
						.on("input", ({ value }) =>
							update({ ...node, cases: [{ ...item, when: { all: [{ ...comparison, value }] } }] }),
						),
				]),
				Field(h, { id: `workflow-${id}-to`, label: comparison.op }, (attrs) =>
					typeof comparison.to === "boolean"
						? [
								Select(h)
									.attrs(attrs)
									.value(String(comparison.to))
									.disabled(comparison.op === "exists")
									.on("change", ({ value }) => setOperand(value === "true"))
									.children(
										h.option.attr("value", "true").children("true"),
										h.option.attr("value", "false").children("false"),
									),
							]
						: [
								Input(h)
									.attrs(attrs)
									.attr("type", typeof comparison.to === "number" ? "number" : "text")
									.attr("step", "any")
									.value(String(comparison.to ?? ""))
									.disabled(comparison.op === "exists")
									.on("input", ({ value }) =>
										setOperand(
											typeof comparison.to === "number"
												? value !== "" && Number.isFinite(Number(value))
													? Number(value)
													: comparison.to
												: value,
										),
									),
							],
				),
				h.div.attrs(sx(styles.row)).children(
					exit("Match", item.then, (target) =>
						update({ ...node, cases: [{ ...item, then: target }] }),
					),
					exit("Otherwise", node.else, (target) => update({ ...node, else: target })),
				),
			]
		}
	}
	return []
}

export const AutomationWorkflow = Html.component({
	name: "AutomationWorkflow",
	props: Schema.Struct({
		id: Schema.String,
		graph: AutomationGraph,
		revision: Schema.Finite,
		prompt: Schema.String,
		archived: Schema.Boolean,
		runs: Schema.Array(Run),
	}),
	model: Schema.Struct({
		editing: Schema.Boolean,
		map: Schema.Boolean,
		selected: Schema.String,
		graph: AutomationGraph,
		prompt: Schema.String,
		source: Schema.NullOr(Schema.String),
		sample: Schema.String,
		sampleMeta: Sample,
		preview: Schema.NullOr(Outcome),
		busy: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
		baseRevision: Schema.Finite,
		basePrompt: Schema.String,
	}),
	message: Message,
	queries: {
		credentials: {
			query: AgentCredentials,
			args: ({ model }) =>
				model.editing && Object.values(model.graph.nodes).some((node) => node.type === "decide")
					? {}
					: undefined,
		},
	},
	restore: false,
})
	.make({
		init: ({ props }) => ({
			editing: false,
			map: false,
			selected: props.graph.start,
			graph: props.graph,
			prompt: props.prompt,
			source: null,
			sample: "{}",
			sampleMeta: { body: null },
			preview: null,
			busy: false,
			error: null,
			baseRevision: props.revision,
			basePrompt: props.prompt,
		}),
		update: {
			Open: ($) =>
				$.evolve({
					editing: true,
					graph: $.props.graph,
					prompt: $.props.prompt,
					error: null,
					baseRevision: $.props.revision,
					basePrompt: $.props.prompt,
				}),
			Recipe: ($, { id }) => {
				const recipe = workflowRecipes[id]
				return $.evolve({
					graph: recipe.graph,
					selected: recipe.graph.start,
					prompt: recipe.prompt ?? $.model.prompt,
					sample: JSON.stringify(recipe.sample, null, 2),
					sampleMeta: { body: recipe.sample },
					preview: null,
					error: null,
				})
			},
			Close: ($) => $.evolve({ editing: false, source: null, error: null, preview: null }),
			ShowYaml: ($) => $.evolve({ source: automationGraphYaml($.model.graph), error: null }),
			ToggleMap: ($) => $.evolve({ map: !$.model.map }),
			SelectNode: ($, { node }) => $.evolve({ selected: node }),
			Yaml: ($, { text }) => $.evolve({ source: text, preview: null }),
			Sample: ($, { text }) => $.evolve({ sample: text, preview: null }),
			Prompt: ($, { text }) => $.evolve({ prompt: text, preview: null }),
			Add: ($, { kind }) => $.evolve({ graph: addStep($.model.graph, kind), preview: null }),
			Replace: ($, { id, node }) =>
				$.evolve({
					graph: { ...$.model.graph, nodes: { ...$.model.graph.nodes, [id]: node } },
					preview: null,
				}),
			Remove: ($, { id }) => $.evolve({ graph: removeStep($.model.graph, id), preview: null }),
			Reference: ($, { reference }) =>
				$.evolve({ prompt: $.model.prompt + reference, preview: null }),
			Load: ($, { run }) =>
				run === "" ? $.model : $.evolve({ busy: true, error: null }).run(Load.make({ run })),
			Loaded: ($, { source }) =>
				$.evolve({
					busy: false,
					sampleMeta: source,
					sample: JSON.stringify(source.body, null, 2),
					preview: null,
				}),
			Submit: ($, { action }) => {
				if ($.model.busy) {
					return $.model
				}
				try {
					const trigger =
						action === "test"
							? { ...$.model.sampleMeta, body: decodeSample($.model.sample) }
							: $.model.sampleMeta
					return $.evolve({ busy: true, error: null }).run(
						Submit.make({
							action,
							id: $.props.id,
							revision: $.model.baseRevision,
							graph: $.model.graph,
							yaml: $.model.source,
							prompt: $.model.prompt,
							savedPrompt: $.model.basePrompt,
							trigger,
						}),
					)
				} catch (error) {
					return $.evolve({ error: errorMessage(error) })
				}
			},
			Tested: ($, { result }) => $.evolve({ busy: false, preview: result }),
			Decoded: ($, { graph }) => $.evolve({ busy: false, graph, source: null, preview: null }),
			Saved: ($, { graph, prompt, revision }) =>
				$.evolve({
					editing: false,
					graph,
					prompt,
					basePrompt: prompt,
					baseRevision: revision,
					busy: false,
					source: null,
					preview: null,
				}),
			Failed: ($, { error }) => $.evolve({ busy: false, error }),
		},
		view: (h, model) => {
			const graph = model.editing ? model.graph : h.props.graph
			const order = simpleChain(graph)
			const defaultGraph = canonicalJson(graph) === canonicalJson(DEFAULT_AUTOMATION_GRAPH)
			const showMap = order === null || model.map
			const selected = Object.hasOwn(graph.nodes, model.selected) ? model.selected : graph.start
			const selectedNode = graph.nodes[selected]
			const sample = parseSample(model.sample)
			const fields = triggerPaths(sample._tag === "Some" ? sample.value : null)
			const credentials = (valueOf(h.queries.credentials) ?? []).filter(
				({ provider }) => provider === "typesafe",
			)
			const button = (label: string, message: Message, disabled = model.busy) =>
				Button(h, { size: "sm", variant: "outline" })
					.disabled(disabled)
					.on("click", message)
					.children(label)
			const text = (
				id: string,
				label: string,
				value: string,
				onInput: (value: string) => Message,
				rows: string,
				source = false,
			) =>
				Field(h, { id, label }, (attrs) => [
					Textarea(h, source ? { style: styles.source } : {})
						.attrs({ ...attrs, rows })
						.value(value)
						.disabled(model.busy)
						.on("input", ({ value }) => onInput(value)),
				])
			return h.section
				.attrs({ "aria-label": "Before the agent runs", ...sx(styles.stack) })
				.children(
					h.div
						.attrs(sx(styles.row))
						.children(
							h.h2.attrs(sx(ui.label, ui.fill)).children("Before the agent runs"),
							order === null || defaultGraph || model.source !== null
								? null
								: button(showMap ? "Show list" : "Show map", Message.ToggleMap()),
							model.editing || h.props.archived ? null : button("Edit workflow", Message.Open()),
						),
					model.error === null ? null : Callout(h, "error", [model.error]),
					model.editing && defaultGraph && model.source === null
						? h.details.children(
								h.summary.children("Start with a recipe"),
								h.ul.attrs(sx(styles.stack)).children(
									workflowRecipeIds.map((id) => {
										const recipe = workflowRecipes[id]
										return h.li
											.key(id)
											.children(
												button(recipe.title, Message.Recipe({ id })),
												h.p.attrs(sx(ui.hint)).children(recipe.description),
											)
									}),
								),
							)
						: null,
					model.source !== null && model.editing
						? [
								text(
									"workflow-yaml",
									"Workflow YAML",
									model.source,
									(text) => Message.Yaml({ text }),
									"12",
									true,
								),
								button("Use YAML in editor", Message.Submit({ action: "useYaml" })),
							]
						: showMap
							? [
									automationWorkflowMap(
										h,
										Object.entries(graph.nodes).map(([id, node]) => ({
											id,
											type: node.type,
											...mapTargets(node),
										})),
										selected,
										(node) => Message.SelectNode({ node }),
										model.preview?.steps ?? [],
									),
									selectedNode === undefined
										? null
										: h.section
												.attrs({ "aria-label": "Selected workflow node", ...sx(styles.node) })
												.children(
													h.strong.children(selected),
													model.editing && order !== null
														? stepFields(h, selected, selectedNode, credentials)
														: h.pre.attrs(sx(styles.detail)).children(
																automationGraphYaml({
																	start: selected,
																	nodes: { [selected]: selectedNode },
																}),
															),
												),
								]
							: defaultGraph && !model.editing
								? h.p.attrs(sx(ui.muted)).children("Every firing starts the configured agent.")
								: h.ol.attrs(sx(styles.stack)).children(
										order.map((id) => {
											const node = graph.nodes[id]
											return node === undefined
												? null
												: h.li
														.key(id)
														.attrs(sx(styles.node))
														.children(
															h.div
																.attrs(sx(styles.row))
																.children(
																	h.strong
																		.attrs(sx(ui.fill))
																		.children(node.type === "agent" ? "Start agent" : id),
																	!model.editing || node.type === "agent"
																		? null
																		: button("Remove", Message.Remove({ id })),
																),
															...(model.editing
																? stepFields(h, id, node, credentials)
																: [
																		node.type === "decide" ? h.p.children(node.question.ask) : null,
																	]),
														)
										}),
									),
					!model.editing
						? null
						: [
								h.div
									.attrs(sx(styles.row))
									.children(
										...(model.source !== null || order === null
											? []
											: [
													button(
														"Add condition",
														Message.Add({ kind: "if" }),
														model.busy || order.length >= MAX_AUTOMATION_NODES,
													),
													button(
														"Add question",
														Message.Add({ kind: "decide" }),
														model.busy || order.length >= MAX_AUTOMATION_NODES,
													),
												]),
										model.source === null ? button("Edit workflow YAML", Message.ShowYaml()) : null,
									),
								text(
									"workflow-prompt",
									"Starting message",
									model.prompt,
									(text) => Message.Prompt({ text }),
									"3",
								),
								Field(
									h,
									{
										id: "workflow-reference",
										label: "Insert a trigger field in the starting message",
									},
									(attrs) => [
										Select(h)
											.attrs(attrs)
											.value("")
											.disabled(model.busy)
											.on("change", ({ value }) =>
												Message.Reference({ reference: value === "" ? "" : `{{${value}}}` }),
											)
											.children(
												h.option.attr("value", "").children("Select a field"),
												...fields.map((field) =>
													h.option.key(field).attr("value", field).children(field),
												),
											),
									],
								),
								h.h3.attrs(sx(ui.label)).children("Try it"),
								h.p
									.attrs(sx(ui.muted))
									.children(
										"Preview the path and starting message with sample data. Decision questions use the configured model.",
									),
								h.props.runs.length === 0
									? null
									: Field(
											h,
											{ id: "workflow-past-delivery", label: "Load input from a run" },
											(attrs) => [
												Select(h)
													.attrs(attrs)
													.value("")
													.disabled(model.busy)
													.on("change", ({ value }) => Message.Load({ run: value }))
													.children(
														h.option.attr("value", "").children("Select a run"),
														...h.props.runs.map(({ id, run }) =>
															h.option.key(id).attr("value", id).children(`Run #${run}`),
														),
													),
											],
										),
								text(
									"workflow-sample",
									"Sample trigger body (JSON)",
									model.sample,
									(text) => Message.Sample({ text }),
									"5",
									true,
								),
								h.div.attrs(sx(styles.row)).children(
									button("Test workflow", Message.Submit({ action: "test" })),
									Button(h, { size: "sm" })
										.disabled(model.busy || h.props.archived)
										.on("click", Message.Submit({ action: "save" }))
										.children("Save workflow"),
									button("Cancel", Message.Close()),
								),
								model.busy ? h.p.attr("role", "status").children("Working…") : null,
								model.preview === null
									? null
									: h.section
											.attrs({ "aria-label": "Preview result", ...sx(styles.stack) })
											.children(
												h.h3.children(
													model.preview.verdict === "waiting" &&
														model.preview.steps.at(-1)?.type === "http"
														? "Would send HTTP request"
														: previewLabel[model.preview.verdict],
												),
												model.preview.error === null
													? null
													: Callout(h, "error", [model.preview.error.message]),
												automationTrace(h, model.preview.steps),
												model.preview.result === undefined
													? null
													: h.pre.attrs(sx(styles.detail)).children(model.preview.result),
												model.preview.text === null
													? null
													: h.pre.attrs(sx(styles.detail)).children(model.preview.text),
											),
							],
				)
		},
	})
	.pipe(Component.provide([Submit.layer, Load.layer, AgentCredentials.layer]))
