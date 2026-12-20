import { branchExits } from "@checkfu/domain/Automation"
import { AutomationNode, MAX_AUTOMATION_EACH_ITEMS } from "@checkfu/sdk/Schemas"
import type { AutomationGraph, AutomationRunStep } from "@checkfu/sdk/Schemas"
import { Description, DescriptionList } from "@checkfu/ui/collection"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Schema, Stream } from "effect"
import { WorkflowAgentIdentity, WorkflowOverview, workflowTargets } from "../workflow-overview.ts"
import { agentPaths, workflowAgentChecks, WorkflowAgentVersion } from "./WorkflowAgentStep.ts"
import { eachSummary } from "./WorkflowEachEditor.ts"
import * as stylex from "@stylexjs/stylex"

export const approvalPaths = [
	["approved", "When approved"],
	["declined", "When declined"],
	["timed_out", "When time runs out"],
] as const

export const scriptPaths = [
	["out", "On success", "End workflow"],
	["error", "On script error", "Fail run"],
	["refused", "When the guard refuses", "End workflow"],
] as const

export const httpPaths = [
	["out", "On success", "End workflow"],
	["error", "On request error", "Fail run"],
	["refused", "When the guard refuses", "End workflow"],
] as const

export const toolPaths = [
	["out", "On success", "End workflow"],
	["error", "On tool error", "Fail run"],
	["refused", "When the guard refuses", "End workflow"],
] as const

export const modelPaths = [
	["out", "On success", "End workflow"],
	["error", "On model error", "Fail run"],
] as const

export const childPaths = [
	["out", "On completion", "End workflow"],
	["error", "On child run error", "Fail run"],
] as const

export const parallelPaths = [
	["out", "After all branches complete", "End workflow"],
	["error", "On branch error", "Fail run"],
] as const

export const eachPaths = [
	["out", "On completion", "End workflow"],
	["error", "On item error", "Fail run"],
] as const

export const transformPaths = [
	["out", "On success", "End workflow"],
	["error", "On transform error", "Fail run"],
] as const

type WaitNode = Extract<typeof AutomationNode.Encoded, { type: "wait" }>

export const waitExitLabel = (node: WaitNode, exit: "out" | "timed_out") =>
	exit === "timed_out"
		? "When time runs out"
		: "for" in node
			? "After the delay"
			: "When the signal arrives"

const CARD_WIDTH = 164
const CARD_HEIGHT = 52
const COLUMN_PITCH = 230
const ROW_PITCH = 76
const PADDING = 18
const WorkflowCard = Html.ref("AutomationWorkflowMap.card", "button")
export const revealWorkflowCard = (node: string) =>
	HtmlCommand.scrollIntoView(WorkflowCard.at(node), () => Component.noop, {
		block: "nearest",
		inline: "nearest",
	})
export const focusWorkflowCard = (node: string) =>
	[
		HtmlCommand.focus(WorkflowCard.at(node), () => Component.noop, { preventScroll: true }),
		revealWorkflowCard(node),
	] as const

const styles = stylex.create({
	mapGroup: { display: "grid", gap: space.sm, minWidth: 0 },
	frame: {
		overflow: "auto",
		maxHeight: "24rem",
		boxSizing: "border-box",
		width: "fit-content",
		maxWidth: "100%",
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
	},
	map: { position: "relative", marginInline: "auto" },
	lines: { position: "absolute", inset: 0, pointerEvents: "none", color: color.focus },
	taken: { color: color.blue },
	card: {
		position: "absolute",
		boxSizing: "border-box",
		display: "flex",
		flexDirection: "column",
		justifyContent: "center",
		alignItems: "flex-start",
		gap: space.xs,
		paddingInline: space.md,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.md,
		textAlign: "start",
		backgroundColor: color.background,
		color: color.foreground,
	},
	button: {
		cursor: "pointer",
		outline: { default: null, ":focus-visible": `2px solid ${color.focus}` },
		outlineOffset: 2,
		scrollMargin: 4,
	},
	selected: { borderColor: color.foreground, boxShadow: `0 0 0 1px ${color.foreground}` },
	visited: { backgroundColor: color.blueSurface, borderColor: color.blue },
	id: {
		maxWidth: "100%",
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
		fontFamily: font.mono,
	},
	type: { color: color.mutedText },
	preview: { display: "grid", gap: space.md, minWidth: 0 },
	step: {
		display: "grid",
		gap: space.sm,
		borderInlineStart: `2px solid ${color.border}`,
		paddingInlineStart: space.lg,
	},
	detail: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
})

const nodeLabel: Record<AutomationRunStep["type"], string> = {
	agent: "Agent",
	if: "Condition",
	decide: "Decision",
	model: "Model",
	consolidate: "Consolidate notes",
	http: "HTTP request",
	tool: "Tool call",
	code: "Script",
	each: "For each",
	batch: "Batch of Sessions",
	transform: "Transform items",
	run: "Run automation",
	parallel: "Run in parallel",
	memory: "Memory",
	file: "File",
	artifact: "Artifact or Skill",
	sessions: "Read Sessions",
	message: "Message a Session",
	wait: "Wait",
	approve: "Approval",
	end: "End",
}

export const workflowModelUse = (node: typeof AutomationNode.Encoded): string => {
	if (node.type === "agent") {
		return node.criteria === undefined ? "Agent model turn" : "Agent model turns and judgments"
	}
	if (node.type === "model") {
		return "One model call"
	}
	if (node.type === "consolidate") {
		return "One model call per chunk of Session transcripts"
	}
	if (node.type === "batch") {
		return "One Agent model turn per item"
	}
	if (node.type === "decide") {
		return "Model judgment"
	}
	if (node.type === "message" || (node.type === "each" && node.do.type === "message")) {
		return "Can start a Session model turn"
	}
	if (node.type === "parallel") {
		return "Depends on the branches"
	}
	if (node.type === "run" || (node.type === "each" && node.do.type === "run")) {
		return "Depends on the child workflow"
	}
	if ("guard" in node && node.guard !== undefined) {
		return "Model judgment before the action"
	}
	return "No model calls"
}

export function workflowNamedExits(node: typeof AutomationNode.Encoded) {
	if (node.type === "end") {
		return []
	}
	return node.type === "if"
		? [
				...node.cases.map(({ then }, index) => [`case_${index + 1}`, then] as const),
				["else", node.else] as const,
			]
		: Object.entries(node.then ?? {})
}

export const inlinePathStarts = (node: typeof AutomationNode.Encoded) =>
	node.type === "parallel"
		? Object.values(node.branches).flatMap((branch) => ("start" in branch ? [branch.start] : []))
		: []

export const mapTargets = (node: typeof AutomationNode.Encoded) => {
	if ((node.type !== "if" && node.type !== "decide") || node.repeat === undefined) {
		const targets = [...inlinePathStarts(node), ...workflowTargets(node)]
		return { targets: [...new Set(targets.filter((target) => target !== null))] }
	}
	const branches = workflowNamedExits(node)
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

export const serialWorkflowTargets = (node: typeof AutomationNode.Encoded) => {
	const starts = new Set(inlinePathStarts(node))
	return mapTargets(node).targets.filter((id) => !starts.has(id))
}

export function workflowPathMembers(
	graph: typeof AutomationGraph.Encoded,
	starts: ReadonlyArray<string>,
	includeNested: boolean,
) {
	const members = new Set(starts)
	for (const id of members) {
		const node = graph.nodes[id]
		if (node !== undefined) {
			const targets = includeNested ? mapTargets(node).targets : serialWorkflowTargets(node)
			for (const target of targets) {
				members.add(target)
			}
		}
	}
	return members
}

export function forwardDestinations(graph: typeof AutomationGraph.Encoded, source: string) {
	const incoming = new Map<string, Array<string>>()
	for (const [id, node] of Object.entries(graph.nodes)) {
		for (const target of mapTargets(node).targets) {
			const previous = incoming.get(target)
			if (previous === undefined) {
				incoming.set(target, [id])
			} else {
				previous.push(id)
			}
		}
	}
	const ancestors = new Set([source])
	for (const node of ancestors) {
		for (const parent of incoming.get(node) ?? []) {
			ancestors.add(parent)
		}
	}
	const scopes = new Map<string, string>()
	for (const node of Object.values(graph.nodes)) {
		for (const start of inlinePathStarts(node)) {
			for (const member of workflowPathMembers(graph, [start], false)) {
				scopes.set(member, start)
			}
		}
	}
	const scope = scopes.get(source)
	return Object.keys(graph.nodes).filter((id) => !ancestors.has(id) && scopes.get(id) === scope)
}

export interface WorkflowMapNode {
	readonly id: string
	readonly label?: string
	readonly type: AutomationRunStep["type"]
	readonly targets: ReadonlyArray<string>
	readonly repeat?: string
}

type PositionedCard = WorkflowMapNode & { readonly x: number; readonly y: number }

function cardInDirection(
	cards: ReadonlyArray<PositionedCard>,
	from: PositionedCard,
	{ key, alt, ctrl, meta, shift, composing }: Html.KeyPayload,
) {
	if (alt || ctrl || meta || shift || composing) {
		return undefined
	}
	switch (key) {
		case "ArrowLeft":
		case "ArrowRight": {
			const direction = key === "ArrowLeft" ? -1 : 1
			const closest = cards
				.filter((card) => (card.x - from.x) * direction > 0)
				.toSorted(
					(left, right) =>
						(left.x - right.x) * direction ||
						Math.abs(left.y - from.y) - Math.abs(right.y - from.y),
				)[0]
			return closest?.id ?? from.id
		}
		case "ArrowUp":
		case "ArrowDown": {
			const direction = key === "ArrowUp" ? -1 : 1
			const closest = cards
				.filter((card) => card.x === from.x && (card.y - from.y) * direction > 0)
				.toSorted((above, below) => (above.y - below.y) * direction)[0]
			return closest?.id ?? from.id
		}
		default:
			return undefined
	}
}

const placeNodes = (nodes: ReadonlyArray<WorkflowMapNode>) => {
	const incoming = new Map(nodes.map(({ id }) => [id, 0]))
	const depth = new Map(nodes.map(({ id }) => [id, 0]))
	const byId = new Map(nodes.map((node) => [node.id, node]))
	for (const { targets } of nodes) {
		for (const target of targets) {
			const count = incoming.get(target)
			if (count !== undefined) {
				incoming.set(target, count + 1)
			}
		}
	}
	const ready = nodes.filter(({ id }) => incoming.get(id) === 0)
	for (const node of ready) {
		for (const target of node.targets) {
			const child = byId.get(target)
			if (child === undefined) {
				continue
			}
			depth.set(target, Math.max(depth.get(target) ?? 0, (depth.get(node.id) ?? 0) + 1))
			const count = (incoming.get(target) ?? 0) - 1
			incoming.set(target, count)
			if (count === 0) {
				ready.push(child)
			}
		}
	}
	const columns = Map.groupBy(nodes, ({ id }) => depth.get(id) ?? 0)
	const rows = Math.max(1, ...Array.from(columns.values(), (column) => column.length))
	const width = Math.max(0, ...columns.keys()) * COLUMN_PITCH + CARD_WIDTH + PADDING * 2
	const height = (rows - 1) * ROW_PITCH + CARD_HEIGHT + PADDING * 2
	const cards = Array.from(columns.entries())
		.sort(([left], [right]) => left - right)
		.flatMap(([column, members]) =>
			members.map((node, row) => ({
				...node,
				x: PADDING + column * COLUMN_PITCH,
				y: PADDING + (row + (rows - members.length) / 2) * ROW_PITCH,
			})),
		)
	return { cards, width, height }
}

interface WorkflowMapNavigation<M> {
	readonly select: (id: string) => M
	readonly focus: (id: string) => M
}

export function automationWorkflowMap<M>(
	h: Html.H<M>,
	nodes: ReadonlyArray<WorkflowMapNode>,
	selected: string,
	navigation: WorkflowMapNavigation<M> | undefined,
	steps: ReadonlyArray<AutomationRunStep>,
) {
	const { cards, width, height } = placeNodes(nodes)
	const endpoints = new Map(cards.map((card) => [card.id, card]))
	const visited = new Map(steps.map(({ node, exit }) => [node, exit]))
	const taken = new Set(steps.slice(1).map(({ node }, index) => `${steps[index]?.node}/${node}`))
	const map = h.div
		.attrs({
			...sx(styles.frame),
			role: "region",
			"aria-label": "Workflow map",
			"aria-description":
				navigation === undefined ? undefined : "Use arrow keys to move between steps.",
			tabindex: "0",
		})
		.children(
			h.div.attrs({ ...sx(styles.map), style: `width:${width}px;height:${height}px` }).children(
				h.svg
					.attrs({
						...sx(styles.lines),
						"aria-hidden": "true",
						width: String(width),
						height: String(height),
					})
					.children(
						cards.flatMap((from) =>
							[
								...from.targets.map((target) => ({ target, loop: false })),
								...(from.repeat === undefined ? [] : [{ target: from.repeat, loop: true }]),
							].flatMap(({ target, loop }) => {
								const to = endpoints.get(target)
								if (to === undefined) {
									return []
								}
								const x = from.x + CARD_WIDTH
								const y1 = from.y + CARD_HEIGHT / 2
								const y2 = to.y + CARD_HEIGHT / 2
								const bend = (x + to.x) / 2
								return [
									h.path.key(`${from.id}/${target}/${loop ? "loop" : "forward"}`).attrs({
										...sx(taken.has(`${from.id}/${target}`) ? styles.taken : undefined),
										d: loop
											? `M ${from.x + CARD_WIDTH / 2} ${from.y} C ${from.x + CARD_WIDTH / 2} ${from.y - 16} ${to.x + CARD_WIDTH / 2} ${to.y - 16} ${to.x + CARD_WIDTH / 2} ${to.y}`
											: `M ${x} ${y1} C ${bend} ${y1} ${bend} ${y2} ${to.x} ${y2}`,
										fill: "none",
										stroke: "currentColor",
										"stroke-width": "2",
										...(loop ? { "stroke-dasharray": "4 4" } : {}),
									}),
								]
							}),
						),
					),
				cards.map((card) => {
					const attrs = {
						...sx(
							styles.card,
							navigation === undefined ? undefined : styles.button,
							visited.has(card.id) ? styles.visited : undefined,
							card.id === selected ? styles.selected : undefined,
						),
						style: `width:${CARD_WIDTH}px;height:${CARD_HEIGHT}px;left:${card.x}px;top:${card.y}px`,
						title: card.label ?? card.id,
					}
					const contents = [
						h.strong.attrs(sx(styles.id)).children(card.label ?? card.id),
						h.small.attrs(sx(styles.type)).children(visited.get(card.id) ?? nodeLabel[card.type]),
					]
					return navigation === undefined
						? h.div.key(card.id).attrs(attrs).children(contents)
						: h.button
								.key(card.id)
								.ref(WorkflowCard.at(card.id))
								.attrs({
									...attrs,
									type: "button",
									"aria-pressed": card.id === selected ? "true" : "false",
								})
								.on("click", navigation.select(card.id))
								.on(
									"keydown",
									(event) => {
										const target = cardInDirection(cards, card, event)
										return target === undefined ? undefined : navigation.focus(target)
									},
									{ preventDefault: true },
								)
								.children(contents)
				}),
			),
		)
	return navigation === undefined
		? map
		: h.div
				.attrs(sx(styles.mapGroup))
				.children(
					map,
					h.p.attrs(sx(ui.hint)).children("Arrow keys move between steps. Enter opens a step."),
				)
}

export const automationPathMap = <M>(
	h: Html.H<M>,
	steps: ReadonlyArray<AutomationRunStep>,
	selected: string,
	navigation: WorkflowMapNavigation<M>,
) => {
	const trace = steps.map((step, index) => ({ ...step, node: String(index) }))
	return automationWorkflowMap(
		h,
		trace.map(({ node, type, visit }, index) => {
			const next = trace[index + 1]
			const name = steps[index]?.node ?? node
			return {
				id: node,
				type,
				label: visit === undefined ? name : `${name} · ${visit}`,
				targets: next === undefined ? [] : [next.node],
			}
		}),
		selected,
		navigation,
		trace,
	)
}

const decodeNode = Schema.decodeUnknownOption(AutomationNode)

const timeUnits = [
	[86_400, "day"],
	[3600, "hour"],
	[60, "minute"],
] as const

const formatTimeout = (seconds: number) => {
	const [factor, unit] = timeUnits.find(([factor]) => seconds % factor === 0) ?? [1, "second"]
	return new Intl.NumberFormat(undefined, { style: "unit", unit, unitDisplay: "long" }).format(
		seconds / factor,
	)
}

function selectedStep<M>(
	h: Html.H<M>,
	id: string,
	raw: Schema.JsonObject | undefined,
	defaultAgent: typeof WorkflowAgentIdentity.Type | null,
) {
	if (raw === undefined) {
		return null
	}
	const rawView = h.pre.attrs(sx(styles.detail)).children(JSON.stringify(raw, null, 2))
	const decoded = decodeNode(raw)
	const node = decoded._tag === "Some" ? decoded.value : undefined
	const panel = h.section.attrs({ "aria-label": "Selected workflow node", ...sx(styles.step) })
	const heading = h.div.children(
		h.strong.children(id),
		node === undefined ? null : h.p.attrs(sx(ui.hint)).children(workflowModelUse(node)),
	)
	const details = h.details.children(h.summary.children("Step JSON"), rawView)
	const destination = (target: string | null) =>
		target === null ? "End workflow" : h.code.attrs(sx(ui.codeSmall)).children(target)
	if (node?.type === "agent") {
		const agent = node.agent ?? defaultAgent
		const routes = node.then
		return panel.children(
			heading,
			DescriptionList(h, [
				...Description(h, node.agent === undefined ? "Workflow Agent" : "Pinned Agent", [
					agent === null
						? "Choose an Agent"
						: WorkflowAgentVersion(h, { key: `${agent.id}:${agent.version}`, props: agent }),
				]),
				...Description(h, "Step task", [
					node.prompt === undefined
						? "Uses the Workflow starting message."
						: h.p.attrs(sx(styles.detail)).children(node.prompt),
				]),
				...(routes === undefined
					? Description(h, "Run behavior", ["Hands off to the Session when it starts."])
					: [
							...Description(h, "Turn timeout", [formatTimeout(node.timeout ?? 3600)]),
							...agentPaths.flatMap(([exit, label, endLabel]) => {
								const target = routes[exit]
								return target === undefined
									? []
									: Description(h, label, [target === null ? endLabel : destination(target)])
							}),
						]),
			]),
			workflowAgentChecks(h, node.criteria),
			details,
		)
	}
	if (node?.type === "model") {
		return panel.children(
			heading,
			DescriptionList(h, [
				...Description(h, "Model", [node.model]),
				...Description(h, "Prompt", [h.p.attrs(sx(styles.detail)).children(node.prompt)]),
				...modelPaths.flatMap(([exit, label, endLabel]) =>
					Description(h, label, [
						node.then[exit] === null ? endLabel : destination(node.then[exit]),
					]),
				),
			]),
			details,
		)
	}
	if (node?.type === "approve") {
		return panel.children(
			heading,
			DescriptionList(h, [
				...Description(h, "Approval message", [
					h.p.attrs(sx(styles.detail)).children(node.message),
				]),
				...Description(h, "Step timeout", [
					node.timeout === undefined ? "24 hours (default)" : formatTimeout(node.timeout),
				]),
				...approvalPaths.flatMap(([exit, label]) =>
					Description(h, label, [destination(node.then[exit])]),
				),
			]),
			details,
		)
	}
	if (node?.type === "wait") {
		return panel.children(
			heading,
			DescriptionList(h, [
				...("for" in node
					? Description(h, "Delay", [formatTimeout(node.for)])
					: [
							...Description(h, "Signal name", [
								h.code.attrs(sx(ui.codeSmall)).children(node.until.signal),
							]),
							...Description(h, "Signal timeout", [formatTimeout(node.until.timeout)]),
						]),
				...Description(h, waitExitLabel(node, "out"), [destination(node.then.out)]),
				...("until" in node
					? Description(h, waitExitLabel(node, "timed_out"), [destination(node.then.timed_out)])
					: []),
			]),
			details,
		)
	}
	if (node?.type === "code") {
		return panel.children(
			heading,
			DescriptionList(h, [
				...Description(h, "Script timeout", [
					node.timeout === undefined ? "5 seconds (default)" : formatTimeout(node.timeout),
				]),
				...(node.guard === undefined ? [] : Description(h, "Decision guard", [node.guard.ask])),
				...scriptPaths.flatMap(([exit, label, endLabel]) => {
					const target = node.then[exit]
					return target === undefined
						? []
						: Description(h, label, [target === null ? endLabel : destination(target)])
				}),
			]),
			h.details.children(
				h.summary.children("Script source"),
				h.pre.attrs(sx(styles.detail)).children(node.script),
			),
			details,
		)
	}
	if (node?.type === "http") {
		return panel.children(
			heading,
			DescriptionList(h, [
				...Description(h, "Request", [
					h.code.attrs(sx(styles.detail)).children(node.method, " ", node.url),
				]),
				...Description(h, "Authentication", [
					node.credential === undefined ? "None" : "Vault credential",
				]),
				...(node.guard === undefined ? [] : Description(h, "Decision guard", [node.guard.ask])),
				...httpPaths.flatMap(([exit, label, endLabel]) => {
					const target = node.then[exit]
					return target === undefined
						? []
						: Description(h, label, [target === null ? endLabel : destination(target)])
				}),
			]),
			details,
		)
	}
	if (node?.type === "tool") {
		const operation = node.target.type === "openapi" ? node.target.operation : undefined
		return panel.children(
			heading,
			DescriptionList(h, [
				...Description(h, node.target.type === "mcp" ? "MCP tool" : "OpenAPI operation", [
					h.code
						.attrs(sx(ui.codeSmall))
						.children(node.target.type === "mcp" ? node.target.name : node.target.operation.name),
				]),
				...(operation === undefined
					? []
					: Description(h, "Request", [
							h.code
								.attrs(sx(ui.codeSmall))
								.children(operation.method.toUpperCase(), " ", operation.path),
						])),
				...Description(h, "Server", [h.code.attrs(sx(styles.detail)).children(node.target.url)]),
				...(node.guard === undefined ? [] : Description(h, "Decision guard", [node.guard.ask])),
				...toolPaths.flatMap(([exit, label, endLabel]) => {
					const target = node.then[exit]
					return target === undefined
						? []
						: Description(h, label, [target === null ? endLabel : destination(target)])
				}),
			]),
			details,
		)
	}
	if (node?.type === "each") {
		return panel.children(
			heading,
			DescriptionList(h, [
				...Description(h, "Items", [h.code.attrs(sx(styles.detail)).children(node.items)]),
				...Description(h, "Action", [eachSummary(node)]),
				...Description(h, "Item limit", [String(node.max_items ?? MAX_AUTOMATION_EACH_ITEMS)]),
				...Description(h, "Concurrent actions", [String(node.concurrency ?? 1)]),
				...eachPaths.flatMap(([exit, label, endLabel]) =>
					Description(h, label, [
						node.then[exit] === null ? endLabel : destination(node.then[exit]),
					]),
				),
			]),
			details,
		)
	}
	if (node?.type === "transform") {
		return panel.children(
			heading,
			DescriptionList(h, [
				...Description(h, "Items", [h.code.attrs(sx(styles.detail)).children(node.items)]),
				...Description(h, "Transform", [
					node.operation.type === "map" ? "Map fields" : "Filter items",
				]),
				...transformPaths.flatMap(([exit, label, endLabel]) =>
					Description(h, label, [
						node.then[exit] === null ? endLabel : destination(node.then[exit]),
					]),
				),
			]),
			details,
		)
	}
	if (node?.type === "parallel") {
		return panel.children(
			heading,
			DescriptionList(h, [
				...Object.entries(node.branches).flatMap(([name, branch]) =>
					Description(h, name, [
						"start" in branch
							? destination(branch.start)
							: h.a
									.attrs({
										href: `/automations/${encodeURIComponent(branch.automation_id)}`,
										...sx(ui.link),
									})
									.children("Open child Automation"),
					]),
				),
				...parallelPaths.flatMap(([exit, label, endLabel]) =>
					Description(h, label, [
						node.then[exit] === null ? endLabel : destination(node.then[exit]),
					]),
				),
			]),
			details,
		)
	}
	if (node?.type === "run") {
		return panel.children(
			heading,
			DescriptionList(h, [
				...Description(h, "Automation", [
					h.a
						.attrs({
							href: `/automations/${encodeURIComponent(node.automation_id)}`,
							...sx(ui.link),
						})
						.children("Open child Automation"),
				]),
				...childPaths.flatMap(([exit, label, endLabel]) =>
					Description(h, label, [
						node.then[exit] === null ? endLabel : destination(node.then[exit]),
					]),
				),
			]),
			details,
		)
	}
	if (node?.type === "end") {
		return panel.children(
			heading,
			DescriptionList(
				h,
				Description(h, "Run result", [
					node.result === undefined
						? "No result is saved."
						: h.p.attrs(sx(styles.detail)).children(node.result),
				]),
			),
			details,
		)
	}
	if (node?.type !== "if" && node?.type !== "decide") {
		return panel.children(heading, rawView)
	}
	const paths = branchExits(node).map(({ name, target }) => ({
		label:
			node.type !== "if"
				? name
				: name === "else"
					? "Otherwise"
					: node.cases.length === 1
						? "Match"
						: `Match ${name.slice("case_".length)}`,
		target,
		repeats: node.repeat?.exit === name,
	}))
	if (node.repeat !== undefined) {
		paths.push({ label: "At repeat limit", target: node.repeat.exhausted, repeats: false })
	}
	return panel.children(
		heading,
		node.type === "decide"
			? DescriptionList(h, [
					...Description(h, "Question", [h.p.attrs(sx(styles.detail)).children(node.question.ask)]),
					...Description(h, "Input", [h.p.attrs(sx(styles.detail)).children(node.input)]),
				])
			: null,
		h.section.attr("aria-label", "Branch paths").children(
			DescriptionList(
				h,
				paths.flatMap(({ label, target, repeats }) =>
					Description(h, label, [
						destination(target),
						repeats ? h.span.attrs(sx(ui.hint)).children(" · Repeats") : null,
					]),
				),
			),
		),
		details,
	)
}

const MapMessage = UiSchema.TaggedEnum({ Selected: { node: Schema.String } })
const PreviewMessage = UiSchema.TaggedEnum({
	Selected: { node: Schema.String },
	FocusCard: { node: Schema.String },
	Reveal: { node: Schema.String },
})

export const AutomationWorkflowPreviewMap = Html.component({
	name: "AutomationWorkflowPreviewMap",
	props: Schema.Struct({
		selected: Schema.String,
		definition: WorkflowOverview.fields.definition,
		agent: Schema.NullOr(WorkflowAgentIdentity),
	}),
	model: Schema.Null,
	message: PreviewMessage,
	events: MapMessage,
	restore: false,
}).make({
	init: () => null,
	subscriptions: ({ props: { selected, definition } }) =>
		selected === definition.start
			? []
			: [
					Subscription.make("selected-workflow-card", selected, () =>
						Stream.succeed(PreviewMessage.Reveal({ node: selected })),
					),
				],
	update: {
		Selected: ($, { node }) => $.emit(MapMessage.Selected({ node })),
		FocusCard: ($, { node }) => $.run(...focusWorkflowCard(node)),
		Reveal: ($, { node }) => $.run(revealWorkflowCard(node)),
	},
	view: (h) => {
		const { selected, definition, agent } = h.props
		const nodes = Object.entries(definition.nodes).flatMap(([id, raw]) => {
			const node = decodeNode(raw)
			return node._tag === "None" ? [] : [{ id, type: node.value.type, ...mapTargets(node.value) }]
		})
		return h.div.attrs(sx(styles.preview)).children(
			automationWorkflowMap(
				h,
				nodes,
				selected,
				{
					select: (node) => PreviewMessage.Selected({ node }),
					focus: (node) => PreviewMessage.FocusCard({ node }),
				},
				[],
			),
			selectedStep(h, selected, definition.nodes[selected], agent),
		)
	},
})
