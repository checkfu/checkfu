import {
	budgetsArchive,
	budgetsCreate,
	budgetsList,
	budgetsPause,
	budgetsResume,
	budgetsUpdate,
} from "@checkfu/sdk/fetch"
import type { MAX_BUDGET_NAME_LENGTH } from "@checkfu/sdk/Schemas"
import { Chip, DataTable, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { apiRequest, errorMessage, newIdempotencyKey, withSignal } from "../api.ts"
import {
	BUDGET_METRICS,
	BUDGET_WINDOWS,
	editBudgetLimit,
	parseBudgetLimit,
} from "../budget-format.ts"
import { AgentNames } from "../effect-ui/AgentNames.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { errorOf, listOf, valueOf } from "../effect-ui/query-result.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"

const styles = stylex.create({
	root: { display: "contents" },
	form: {
		maxWidth: "36rem",
		display: "flex",
		flexDirection: "column",
		gap: space.lg,
		padding: space.xl,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
	},
	actions: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
	rowActions: {
		display: "flex",
		flexWrap: { default: "nowrap", [screen.compact]: "wrap" },
		gap: space.xs,
	},
	name: {
		display: "inline-block",
		maxWidth: { default: "24rem", [screen.compact]: "none" },
		whiteSpace: "normal",
		overflowWrap: "anywhere",
	},
	budgetName: { minWidth: { default: "10rem", [screen.compact]: 0 } },
	stacked: { display: "flex", flexDirection: "column", gap: space.xs },
	loadMore: { alignSelf: "flex-start" },
})

const CreateTrigger = Html.ref("Budgets.createTrigger", "button")
const EditTrigger = Html.ref("Budgets.editTrigger", "button")
const PauseTrigger = Html.ref("Budgets.pauseTrigger", "button")
const ArchiveTrigger = Html.ref("Budgets.archiveTrigger", "button")
const CancelButton = Html.ref("Budgets.cancel", "button")
const NameInput = Html.ref("Budgets.name", "input")
const ignoreFocusResult = () => Component.noop

// Loading the SDK's schemas for these would put the page over its cold JavaScript limit.
const NAME_LENGTH: typeof MAX_BUDGET_NAME_LENGTH = 120
const BudgetScopeKind = Schema.Literals(["workspace", "agent", "session"])
const BudgetMetric = Schema.Literals([
	"total_spend_micro_usd",
	"total_tokens",
	"machine_ms",
	"agent_ms",
	"storage_bytes",
])
const BudgetWindowKind = Schema.Literals(["daily", "monthly", "lifetime"])
const BudgetAction = Schema.Literals(["alert", "block"])

const Budget = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	scope: BudgetScopeKind,
	target: Schema.NullOr(Schema.String),
	metric: BudgetMetric,
	window: BudgetWindowKind,
	spent: Schema.Int,
	warnAt: Schema.Int,
	limit: Schema.Int,
	action: BudgetAction,
	state: Schema.Literals(["within", "warned", "over", "blocking", "unpriced", "paused"]),
})
const STATE_CHIP = {
	within: ["Within limit", "green"],
	warned: ["Past warning", "yellow"],
	over: ["Over limit", "red"],
	blocking: ["Blocking", "red"],
	unpriced: ["Blocking", "red"],
	paused: ["Paused", "gray"],
} as const

const SCOPES = [
	["workspace", "The whole workspace"],
	["agent", "One agent"],
	["session", "One session"],
] as const
const METRICS = BudgetMetric.literals.map((id) => [id, BUDGET_METRICS[id].label] as const)
const WINDOWS = [
	["daily", "Every day (UTC)"],
	["monthly", "Every month (UTC)"],
	["lifetime", "Never"],
] as const
const ACTIONS = [
	["alert", "Alert only"],
	["block", "Stop new model requests"],
] as const

const Draft = Schema.Struct({
	name: Schema.String,
	scope: BudgetScopeKind,
	target: Schema.String,
	metric: BudgetMetric,
	window: BudgetWindowKind,
	limit: Schema.String,
	action: BudgetAction,
	// Sent with a create, and renewed by every change: the same draft makes one budget, however often it is sent.
	key: Schema.String,
})
const DraftChange = UiSchema.TaggedEnum({
	Name: { value: Schema.String },
	Scope: { value: BudgetScopeKind },
	Target: { value: Schema.String },
	Metric: { value: BudgetMetric },
	Window: { value: BudgetWindowKind },
	Limit: { value: Schema.String },
	Action: { value: BudgetAction },
})

const newDraft: Omit<typeof Draft.Type, "key"> = {
	name: "",
	scope: "workspace",
	target: "",
	metric: "total_spend_micro_usd",
	window: "monthly",
	limit: "",
	action: "alert",
}

const changeDraft = (
	draft: typeof Draft.Type,
	change: typeof DraftChange.Type,
): typeof Draft.Type => {
	switch (change._tag) {
		case "Name":
			return { ...draft, name: change.value }
		case "Scope":
			return { ...draft, scope: change.value, target: "" }
		case "Target":
			return { ...draft, target: change.value }
		case "Metric":
			return {
				...draft,
				metric: change.value,
				limit: "",
				...(change.value === "storage_bytes"
					? { scope: "workspace" as const, target: "", action: "alert" as const }
					: {}),
			}
		case "Window":
			return { ...draft, window: change.value }
		case "Limit":
			return { ...draft, limit: change.value }
		case "Action":
			return { ...draft, action: change.value }
	}
}

const Write = UiSchema.TaggedEnum({
	Create: {
		name: Schema.String,
		scope: BudgetScopeKind,
		target: Schema.NullOr(Schema.String),
		metric: BudgetMetric,
		window: BudgetWindowKind,
		limit: Schema.Int,
		action: BudgetAction,
		key: Schema.String,
	},
	Update: {
		id: Schema.String,
		name: Schema.optionalKey(Schema.String),
		limit: Schema.optionalKey(Schema.Int),
		action: Schema.optionalKey(BudgetAction),
		reason: Schema.optionalKey(Schema.String),
	},
	Pause: { id: Schema.String },
	Resume: { id: Schema.String },
	Archive: { id: Schema.String },
})

const createBody = (write: typeof Write.cases.Create.Type) => ({
	name: write.name,
	scope_kind: write.scope,
	...(write.target === null ? {} : { scope_resource_id: write.target }),
	metric: write.metric,
	window_kind: write.window,
	hard_limit: write.limit,
	action: write.action,
})

const updateBody = ({ name, limit, action, reason }: typeof Write.cases.Update.Type) => ({
	...(name === undefined ? {} : { name }),
	...(limit === undefined ? {} : { hard_limit: limit }),
	...(action === undefined ? {} : { action }),
	...(reason === undefined ? {} : { confirm: true, reason }),
})

/** The write a form asks for, or undefined while it cannot be saved. An edit sends only what changed. */
const writeOf = (
	budget: typeof Budget.Type | null,
	draft: typeof Draft.Type,
): typeof Write.Type | undefined => {
	const name = draft.name.trim()
	if (name === "" || Array.from(name).length > NAME_LENGTH) {
		return undefined
	}
	const limit = parseBudgetLimit(draft.limit, draft.metric)
	if (budget !== null) {
		const sameLimit = draft.limit === editBudgetLimit(budget.limit, budget.metric)
		if (!sameLimit && limit === undefined) {
			return undefined
		}
		const changed = {
			...(name === budget.name ? {} : { name }),
			...(sameLimit || limit === undefined || limit === budget.limit ? {} : { limit }),
			...(draft.action === budget.action ? {} : { action: draft.action }),
		}
		return Object.keys(changed).length === 0
			? undefined
			: Write.Update({ id: budget.id, ...changed })
	}
	const target = draft.scope === "workspace" ? null : draft.target.trim()
	return limit === undefined || target === ""
		? undefined
		: Write.Create({
				name,
				scope: draft.scope,
				target,
				metric: draft.metric,
				window: draft.window,
				limit,
				action: draft.action,
				key: draft.key,
			})
}

class ListBudgets extends Query.InfiniteService<ListBudgets>()("dashboard/ListBudgets", {
	args: {},
	page: Schema.Struct({
		rows: Schema.Array(Budget),
		next: Schema.NullOr(Schema.String),
		cursor: Schema.NullOr(Schema.String),
	}),
	items: ({ rows }) => rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: (last, pages) =>
		last.next === null || pages.some(({ cursor }) => cursor === last.next)
			? Option.none()
			: Option.some(last.next),
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer((_, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = await apiRequest(budgetsList, {
					query: {
						limit: 100,
						order: "desc",
						...Option.match(cursor, { onNone: () => ({}), onSome: (page) => ({ page }) }),
					},
					...withSignal(signal),
				})
				return {
					rows: page.data.map((budget) => ({
						id: budget.id,
						name: budget.name,
						scope: budget.scope_kind,
						target: budget.scope_resource_id,
						metric: budget.metric,
						window: budget.window_kind,
						spent: budget.spent_units,
						warnAt: budget.soft_limit,
						limit: budget.hard_limit,
						action: budget.action,
						state:
							budget.status === "paused"
								? ("paused" as const)
								: budget.blocked_by_unpriced_request
									? ("unpriced" as const)
									: budget.hard_threshold_reached
										? budget.action === "block"
											? ("blocking" as const)
											: ("over" as const)
										: budget.soft_threshold_reached
											? ("warned" as const)
											: ("within" as const),
					})),
					next: page.next_page,
					cursor: Option.getOrNull(cursor),
				}
			},
			catch: errorMessage,
		}),
	)
}

/** The running work a change stops at once, counted by the API up to STOPS_COUNTED of each. */
const Stops = Schema.Struct({ sessions: Schema.Int, runs: Schema.Int, reason: Schema.String })
const STOPS_COUNTED = 100
const counted = (count: number, one: string, many: string): ReadonlyArray<string> =>
	count === 0
		? []
		: [`${count < STOPS_COUNTED ? "" : "at least "}${count} ${count === 1 ? one : many}`]
const stopsText = ({ sessions, runs }: typeof Stops.Type): string => {
	const work = [
		...counted(sessions, "running session", "running sessions"),
		...counted(runs, "running automation run", "running automation runs"),
	].join(" and ")
	return `This limit is already reached, so saving stops new model requests at once.${
		work === "" ? "" : ` That includes ${work}.`
	}`
}

const Task = UiSchema.TaggedEnum({
	Idle: {},
	Form: {
		budget: Schema.NullOr(Budget),
		draft: Draft,
		stops: Schema.NullOr(Stops),
		preview: Schema.optionalKey(Schema.String),
	},
	Archive: { id: Schema.String },
	Resume: { id: Schema.String },
})
const Message = UiSchema.TaggedEnum({
	ClickedMore: {},
	ClickedMoreAgents: {},
	ClickedRetry: {},
	ClickedCreate: {},
	ClickedEdit: { budget: Budget },
	ClickedArchive: { id: Schema.String },
	ClickedPause: { id: Schema.String },
	ClickedResume: { budget: Budget },
	ChangedDraft: { change: DraftChange },
	Closed: {},
	ChangedReason: { value: Schema.String },
	ClickedPreview: {},
	Submitted: {},
	Confirmed: {},
	Previewed: { write: Write, stops: Schema.NullOr(Stops), summary: Schema.NullOr(Schema.String) },
	Saved: {},
	FailedSave: { message: Schema.String },
})
type Message = typeof Message.Type

class PreviewBudget extends Command.Service<PreviewBudget>()("dashboard/PreviewBudget", {
	args: {
		write: Schema.Union([Write.cases.Update, Write.cases.Create]),
		saveIfSafe: Schema.Boolean,
	},
	success: Message,
}) {
	static readonly layer = this.toLayer(({ write, saveIfSafe }) =>
		Effect.promise(async (signal) => {
			try {
				const proposed =
					write._tag === "Create"
						? await apiRequest(budgetsCreate, {
								body: { ...createBody(write), dry_run: true },
								signal,
							})
						: await apiRequest(budgetsUpdate, {
								path: { budget_id: write.id },
								body: { ...updateBody(write), dry_run: true },
								signal,
							})
				const { effect } = proposed
				if (!saveIfSafe && !effect) {
					return Message.FailedSave({ message: "Could not preview this budget." })
				}
				const show = BUDGET_METRICS[proposed.metric].show
				const daily = effect?.daily_average_units
				const date = effect?.reaches_limit_at
				const summary = [
					`${show(proposed.spent_units)} of ${show(proposed.hard_limit)} used.`,
					daily === undefined || daily === null
						? ""
						: `Recent usage averages ${show(daily)} per day.`,
					date ? `At this rate you’ll reach the limit on ${date.slice(0, 10)} (UTC).` : "",
				]
					.filter(Boolean)
					.join(" ")
				return Message.Previewed({
					write,
					summary: saveIfSafe ? null : summary,
					stops:
						effect?.blocks_now === true
							? {
									reason: "",
									sessions: effect.running_session_count,
									runs: effect.running_automation_run_count,
								}
							: null,
				})
			} catch (error) {
				return Message.FailedSave({ message: errorMessage(error) })
			}
		}),
	)
}

class SaveBudget extends Command.Service<SaveBudget>()("dashboard/SaveBudget", {
	args: { write: Write },
	success: Message,
	invalidates: () => [ListBudgets.entry({})],
}) {
	static readonly layer = this.toLayer(({ write }) =>
		Effect.promise(async (signal) => {
			try {
				switch (write._tag) {
					case "Create":
						await apiRequest(budgetsCreate, {
							body: createBody(write),
							idempotencyKey: write.key,
							signal,
						})
						break
					case "Update":
						await apiRequest(budgetsUpdate, {
							path: { budget_id: write.id },
							body: updateBody(write),
							signal,
						})
						break
					case "Pause":
						await apiRequest(budgetsPause, { path: { budget_id: write.id }, signal })
						break
					case "Resume":
						await apiRequest(budgetsResume, { path: { budget_id: write.id }, signal })
						break
					case "Archive":
						await apiRequest(budgetsArchive, { path: { budget_id: write.id }, signal })
						break
				}
				return Message.Saved()
			} catch (error) {
				return Message.FailedSave({ message: errorMessage(error) })
			}
		}),
	)
}

class ReloadBudgets extends Command.Service<ReloadBudgets>()("dashboard/ReloadBudgets", {
	args: {},
	invalidates: () => [ListBudgets.entry({})],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Returns the focus to the control that opened a task. */
const focusTrigger = (task: typeof Task.Type) =>
	task._tag === "Archive"
		? HtmlCommand.focus(ArchiveTrigger.at(task.id), ignoreFocusResult)
		: task._tag === "Resume"
			? HtmlCommand.focus(PauseTrigger.at(task.id), ignoreFocusResult)
			: task._tag === "Form" && task.budget !== null
				? HtmlCommand.focus(EditTrigger.at(task.budget.id), ignoreFocusResult)
				: HtmlCommand.focus(CreateTrigger, ignoreFocusResult)

export const Budgets = Html.component({
	name: "Budgets",
	props: Schema.Struct({}),
	model: Schema.Struct({
		task: Task,
		saving: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		budgets: { query: ListBudgets, args: () => ({}) },
		names: {
			query: AgentNames,
			args: ({ queries }) => {
				const ids = valueOf(queries.budgets)?.items.flatMap(({ scope, target }) =>
					scope === "agent" && target !== null ? [target] : [],
				)
				return ids === undefined || ids.length === 0 ? undefined : { ids: [...new Set(ids)] }
			},
		},
		agents: {
			query: ListWorkspaceItems,
			args: ({ model }) =>
				model.task._tag === "Form" &&
				model.task.budget === null &&
				model.task.draft.scope === "agent"
					? { kind: "agents" as const }
					: undefined,
		},
	},
})
	.make({
		init: () => ({ task: Task.Idle(), saving: false, error: null }),
		update: {
			ClickedMore: ($) => $.loadMore("budgets"),
			ClickedMoreAgents: ($) => $.loadMore("agents"),
			ClickedRetry: ($) =>
				valueOf($.queries.budgets)?.more._tag === "Failed"
					? $.loadMore("budgets")
					: $.run(ReloadBudgets.make({})),
			ClickedCreate: ($) =>
				$.model.saving
					? $.model
					: $.evolve({
							task: Task.Form({
								budget: null,
								draft: { ...newDraft, key: newIdempotencyKey() },
								stops: null,
							}),
							error: null,
						}).run(HtmlCommand.focus(NameInput, ignoreFocusResult)),
			ClickedEdit: ($, { budget }) =>
				$.model.saving
					? $.model
					: $.evolve({
							task: Task.Form({
								budget,
								draft: {
									name: budget.name,
									scope: budget.scope,
									target: budget.target ?? "",
									metric: budget.metric,
									window: budget.window,
									limit: editBudgetLimit(budget.limit, budget.metric),
									action: budget.action,
									key: newIdempotencyKey(),
								},
								stops: null,
							}),
							error: null,
						}).run(HtmlCommand.focus(NameInput, ignoreFocusResult)),
			ClickedArchive: ($, { id }) =>
				$.model.saving ? $.model : $.evolve({ task: Task.Archive({ id }), error: null }),
			ClickedPause: ($, { id }) =>
				$.model.saving
					? $.model
					: $.evolve({ saving: true, error: null }).run(
							SaveBudget.make({ write: Write.Pause({ id }) }),
						),
			ClickedResume: ($, { budget: { id, action, spent, limit } }) =>
				$.model.saving
					? $.model
					: action === "block" && spent >= limit
						? $.evolve({ task: Task.Resume({ id }), error: null })
						: $.evolve({ saving: true, error: null }).run(
								SaveBudget.make({ write: Write.Resume({ id }) }),
							),
			ChangedDraft: ($, { change }) => {
				const { task, saving } = $.model
				return task._tag !== "Form" || saving
					? $.model
					: $.evolve({
							task: Task.Form({
								budget: task.budget,
								draft: { ...changeDraft(task.draft, change), key: newIdempotencyKey() },
								stops: null,
							}),
							error: null,
						})
			},
			Closed: ($) => {
				const { task, saving } = $.model
				return task._tag === "Idle" || saving
					? $.model
					: $.evolve({ task: Task.Idle(), error: null }).run(focusTrigger(task))
			},
			ChangedReason: ($, { value }) => {
				const { task, saving } = $.model
				if (task._tag !== "Form" || !task.stops || saving) {
					return $.model
				}
				return $.evolve({
					task: Task.Form({ ...task, stops: { ...task.stops, reason: value } }),
					error: null,
				})
			},
			ClickedPreview: ($) => {
				const { task, saving } = $.model
				if (task._tag !== "Form" || saving) {
					return $.model
				}
				const write = writeOf(task.budget, task.draft)
				if (write?._tag !== "Create" && write?._tag !== "Update") {
					return $.model
				}
				return $.evolve({
					saving: true,
					error: null,
					task: Task.Form({ budget: task.budget, draft: task.draft, stops: null }),
				}).run(PreviewBudget.make({ write, saveIfSafe: false }))
			},
			Submitted: ($) => {
				const { task, saving } = $.model
				const write = task._tag === "Form" ? writeOf(task.budget, task.draft) : undefined
				if (write === undefined || saving) {
					return $.model
				}
				if (task._tag === "Form" && task.stops && write._tag === "Update") {
					const reason = task.stops.reason.trim()
					if (!reason) {
						return $.model
					}
					return $.evolve({ saving: true, error: null }).run(
						SaveBudget.make({ write: Write.Update({ ...write, reason }) }),
					)
				}
				const started = $.evolve({ saving: true, error: null })
				return write._tag === "Update" &&
					(write.limit !== undefined || write.action !== undefined) &&
					task._tag === "Form" &&
					task.stops === null
					? started.run(PreviewBudget.make({ write, saveIfSafe: true }))
					: started.run(SaveBudget.make({ write }))
			},
			Previewed: ($, { write, stops, summary }) => {
				const { task } = $.model
				if (task._tag !== "Form") {
					return $.model
				}
				if (summary === null && stops === null) {
					return $.run(SaveBudget.make({ write }))
				}
				const shown = $.evolve({
					task: Task.Form({
						budget: task.budget,
						draft: task.draft,
						stops,
						...(summary === null ? {} : { preview: summary }),
					}),
					saving: false,
				})
				return stops === null
					? shown
					: shown.run(HtmlCommand.focus(CancelButton, ignoreFocusResult))
			},
			Confirmed: ($) => {
				const { task, saving } = $.model
				return saving || (task._tag !== "Archive" && task._tag !== "Resume")
					? $.model
					: $.evolve({ saving: true, error: null }).run(
							SaveBudget.make({
								write:
									task._tag === "Archive"
										? Write.Archive({ id: task.id })
										: Write.Resume({ id: task.id }),
							}),
						)
			},
			Saved: ($) => $.evolve({ task: Task.Idle(), saving: false }),
			FailedSave: ($, { message }) => $.evolve({ saving: false, error: message }),
		},
		view: (h, { task, saving, error }) => {
			const result = h.queries.budgets
			const budgets = listOf(result, ({ items }) => items)
			const names = valueOf(h.queries.names)
			const agents = valueOf(h.queries.agents)
			const listError = errorOf(result)
			const more = budgets?.more
			const loadError = listError ?? (more?._tag === "Failed" ? more.error : undefined)
			const edited = (change: typeof DraftChange.Type) => Message.ChangedDraft({ change })
			const choice = <K extends string>(
				field: { readonly id: string; readonly label: string; readonly description?: string },
				options: ReadonlyArray<readonly [K, string]>,
				selected: K,
				disabled: boolean,
				chosen: (value: K) => Message,
			) =>
				Field(h, field, (attrs) => [
					Select(h)
						.attrs(attrs)
						.disabled(disabled || saving)
						.value(selected)
						.on("change", ({ value }) => {
							const option = options.find(([id]) => id === value)
							return option === undefined ? undefined : chosen(option[0])
						})
						.children(
							options.map(([id, label]) => h.option.key(id).attr("value", id).children(label)),
						),
				])
			const form = ({ budget, draft, stops, preview }: typeof Task.cases.Form.Type) => {
				const stored = draft.metric === "storage_bytes"
				const savable = writeOf(budget, draft) !== undefined
				const { unit } = BUDGET_METRICS[draft.metric]
				const limitInvalid =
					draft.limit.trim() !== "" &&
					parseBudgetLimit(draft.limit, draft.metric) === undefined &&
					(budget === null || draft.limit !== editBudgetLimit(budget.limit, budget.metric))
				return h.form
					.attrs({
						"aria-label": budget === null ? "Create budget" : `Edit ${budget.name}`,
						...sx(styles.form),
					})
					.on("submit", Message.Submitted())
					.on("keydown", ({ key, composing }) =>
						key === "Escape" && !composing ? Message.Closed() : undefined,
					)
					.children(
						Field(h, { id: "budget-name", label: "Name" }, (attrs) => [
							Input(h)
								.ref(NameInput)
								.attrs({
									...attrs,
									value: draft.name,
									maxlength: String(NAME_LENGTH),
									autocomplete: "off",
								})
								.disabled(saving)
								.on("input", ({ value }) => edited(DraftChange.Name({ value }))),
						]),
						budget !== null
							? null
							: choice(
									{
										id: "budget-metric",
										label: "What it counts",
										...(stored
											? {
													description:
														"Stored data is counted once a day for the whole workspace, so this budget can only alert.",
												}
											: {}),
									},
									METRICS,
									draft.metric,
									false,
									(value) => edited(DraftChange.Metric({ value })),
								),
						budget !== null
							? null
							: choice(
									{ id: "budget-scope", label: "Applies to" },
									SCOPES,
									draft.scope,
									stored,
									(value) => edited(DraftChange.Scope({ value })),
								),
						budget !== null || draft.scope !== "agent"
							? null
							: [
									choice(
										{ id: "budget-agent", label: "Agent" },
										[
											["", agents === undefined ? "Loading agents…" : "Choose an agent"],
											...(agents?.items ?? [])
												.filter(({ archived }) => !archived)
												.map(({ id, name }) => [id, name] as const),
										],
										draft.target,
										agents === undefined,
										(value) => edited(DraftChange.Target({ value })),
									),
									errorOf(h.queries.agents) === undefined
										? null
										: Callout(h, "error", ["Could not load agents."]),
									agents === undefined || agents.more._tag === "End"
										? null
										: Button(h, { variant: "outline", size: "sm", style: styles.loadMore })
												.disabled(agents.more._tag === "Loading")
												.on("click", Message.ClickedMoreAgents())
												.children("Load more agents"),
								],
						budget !== null || draft.scope !== "session"
							? null
							: Field(h, { id: "budget-session", label: "Session ID" }, (attrs) => [
									Input(h)
										.attrs({
											...attrs,
											value: draft.target,
											autocomplete: "off",
											spellcheck: "false",
										})
										.disabled(saving)
										.on("input", ({ value }) => edited(DraftChange.Target({ value }))),
								]),
						budget !== null
							? null
							: choice(
									{ id: "budget-window", label: "Starts again" },
									WINDOWS,
									draft.window,
									false,
									(value) => edited(DraftChange.Window({ value })),
								),
						Field(
							h,
							{
								id: "budget-limit",
								label: `Limit in ${unit}`,
								description:
									budget === null
										? `${stored ? "" : "Counts what is used after you create the budget. "}Checkfu warns by webhook at 80% of the limit.`
										: "A new limit applies as soon as you save. If the budget stops requests and has already reached it, running sessions stop at their next model request.",
								...(limitInvalid
									? {
											error:
												draft.metric === "total_tokens"
													? "Enter a whole number above 0, without separators."
													: "Enter a number above 0, such as 25 or 2.5.",
										}
									: {}),
							},
							(attrs) => [
								Input(h)
									.attrs({
										...attrs,
										value: draft.limit,
										inputmode: "decimal",
										autocomplete: "off",
									})
									.disabled(saving)
									.on("input", ({ value }) => edited(DraftChange.Limit({ value }))),
							],
						),
						choice(
							{ id: "budget-action", label: "At the limit" },
							ACTIONS,
							draft.action,
							stored,
							(value) => edited(DraftChange.Action({ value })),
						),
						error === null ? null : Callout(h, "error", [error]),
						preview === undefined ? null : h.p.attr("role", "status").children(preview),
						stops === null
							? null
							: [
									Callout(h, "error", [stopsText(stops)]),
									Field(
										h,
										{
											id: "budget-reason",
											label: "Reason for stopping requests",
											description: "This reason appears in the audit log.",
										},
										(attrs) => [
											Input(h)
												.attrs({
													...attrs,
													value: stops.reason,
													maxlength: "500",
													autocomplete: "off",
												})
												.disabled(saving)
												.on("input", ({ value }) => Message.ChangedReason({ value })),
										],
									),
								],
						h.div.attrs(sx(styles.actions)).children(
							Button(h, { type: "submit", variant: stops === null ? "default" : "destructive" })
								.disabled(saving || !savable || stops?.reason.trim() === "")
								.children(
									saving
										? "Working…"
										: budget === null
											? "Create budget"
											: stops === null
												? "Save budget"
												: "Save and stop requests",
								),
							Button(h, { type: "button", variant: "outline" })
								.disabled(saving || !savable)
								.on("click", Message.ClickedPreview())
								.children("Preview"),
							Button(h, { variant: "outline" })
								.ref(CancelButton)
								.disabled(saving)
								.on("click", Message.Closed())
								.children("Cancel"),
						),
					)
			}
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: "Budgets",
					focus: true,
					description:
						"Limits on what this workspace, one agent or one session uses. At its limit a budget alerts, or stops new model requests.",
					actions:
						task._tag === "Form"
							? []
							: [
									Button(h)
										.ref(CreateTrigger)
										.disabled(saving)
										.on("click", Message.ClickedCreate())
										.children("Create budget"),
								],
				}),
				task._tag === "Form" ? form(task) : null,
				task._tag === "Idle" && error !== null ? Callout(h, "error", [error]) : null,
				loadError === undefined
					? null
					: Callout(h, "error", [
							`Could not load budgets: ${loadError}`,
							" ",
							Button(h, { variant: "outline", size: "sm" })
								.on("click", Message.ClickedRetry())
								.children("Try again"),
						]),
				budgets === undefined && !AsyncResult.isInitial(result)
					? null
					: DataTable(h, {
							rows: budgets?.items ?? [],
							...(budgets === undefined ? { pending: 5 } : {}),
							rowKey: ({ id }) => id,
							stackOnSmall: true,
							label: "Budgets",
							empty:
								"No budgets. Nothing limits what this workspace uses, apart from limits set on a session or a run.",
							rowDetail: ({ id, name }) =>
								(task._tag === "Archive" || task._tag === "Resume") && task.id === id
									? {
											hidden: false,
											content: ConfirmAction<Message>(h, {
												id: "confirm-budget",
												...(task._tag === "Archive"
													? {
															label: "Archive budget",
															description: `Archive “${name}”? It stops counting and no longer limits anything. Archiving is permanent.`,
														}
													: {
															label: "Resume and stop requests",
															description: `Resume “${name}”? Its limit is already reached, so new model requests stop at once.`,
														}),
												...(error === null ? {} : { status: error }),
												pending: saving,
												confirm: Message.Confirmed(),
												cancel: Message.Closed(),
											}),
										}
									: undefined,
							columns: [
								{
									key: "name",
									heading: "Name",
									cell: ({ name }) =>
										h.span.attrs(sx(styles.name, styles.budgetName)).children(name),
								},
								{
									key: "scope",
									heading: "Applies to",
									cell: ({ scope, target }) =>
										target === null
											? "Whole workspace"
											: h.a
													.attrs({
														href: `/${scope === "agent" ? "agents" : "sessions"}/${encodeURIComponent(target)}`,
														title: target,
														...sx(styles.name),
													})
													.children(
														scope === "agent"
															? (names?.[target] ?? shortId(target))
															: shortId(target),
													),
								},
								{
									key: "metric",
									heading: "Counts",
									cell: ({ metric }) => BUDGET_METRICS[metric].label,
								},
								{
									key: "spent",
									heading: "Used",
									namedWhenStacked: true,
									cell: ({ metric, spent }) => BUDGET_METRICS[metric].show(spent),
								},
								{
									key: "limit",
									heading: "Limit",
									namedWhenStacked: true,
									cell: ({ metric, limit, warnAt, window }) =>
										h.div
											.attrs(sx(styles.stacked))
											.children(
												`${BUDGET_METRICS[metric].show(limit)} ${BUDGET_WINDOWS[window]}`,
												h.span
													.attrs(sx(ui.caption))
													.children(`Warns at ${BUDGET_METRICS[metric].show(warnAt)}`),
											),
								},
								{
									key: "action",
									heading: "At the limit",
									cell: ({ action }) =>
										action === "block" ? "Stops new model requests" : "Alerts only",
								},
								{
									key: "state",
									heading: "Status",
									cell: ({ state }) =>
										h.div
											.attrs(sx(styles.stacked))
											.children(
												Chip(h, STATE_CHIP[state][0], STATE_CHIP[state][1]),
												state === "unpriced"
													? h.span
															.attrs(sx(ui.caption))
															.children(
																"A request had no known price. Raise the limit or pause the budget.",
															)
													: null,
											),
								},
								{
									key: "actions",
									heading: "Actions",
									cell: (budget) => {
										const { id, name, state } = budget
										const busy = saving || task._tag !== "Idle"
										const pause = state === "paused" ? "Resume" : "Pause"
										return h.div.attrs(sx(styles.rowActions)).children(
											Button(h, { variant: "ghost", size: "sm" })
												.ref(EditTrigger.at(id))
												.attr("aria-label", `Edit ${name}`)
												.disabled(busy)
												.on("click", Message.ClickedEdit({ budget }))
												.children("Edit"),
											Button(h, { variant: "ghost", size: "sm" })
												.ref(PauseTrigger.at(id))
												.attr("aria-label", `${pause} ${name}`)
												.disabled(busy)
												.on(
													"click",
													state === "paused"
														? Message.ClickedResume({ budget })
														: Message.ClickedPause({ id }),
												)
												.children(pause),
											Button(h, { variant: "ghost", size: "sm" })
												.ref(ArchiveTrigger.at(id))
												.attr("aria-label", `Archive ${name}`)
												.disabled(busy)
												.on("click", Message.ClickedArchive({ id }))
												.children("Archive"),
										)
									},
								},
							],
						}),
				more === undefined || more._tag === "End"
					? null
					: Button(h, { variant: "outline", size: "sm", style: styles.loadMore })
							.disabled(more._tag === "Loading")
							.on("click", Message.ClickedMore())
							.children("Load more budgets"),
			)
		},
	})
	.pipe(
		Component.provide([
			ListBudgets.layer,
			AgentNames.layer,
			ListWorkspaceItems.layer,
			PreviewBudget.layer,
			SaveBudget.layer,
			ReloadBudgets.layer,
		]),
	)
