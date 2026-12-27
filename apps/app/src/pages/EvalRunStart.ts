import { isTransientHttpStatus } from "@checkfu/sdk/Errors"
import { evalRunsCreate } from "@checkfu/sdk/fetch"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ApiError, apiRequest, errorMessage, newIdempotencyKey } from "../api.ts"
import { AgentNames } from "../effect-ui/AgentNames.ts"
import { ListVersions } from "../effect-ui/AgentVersionData.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { EvalsChanged } from "../effect-ui/EvalReads.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SessionAgentFilter } from "./SessionAgentFilter.ts"

const styles = stylex.create({
	root: { display: "grid", gap: space.md, justifyItems: "start" },
	field: { width: "min(100%, 22rem)" },
	actions: { display: "flex", flexWrap: "wrap", gap: space.md },
})

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

/** What a person agrees to pay for before an eval run starts. */
export const runCostNotice = (agent: string, cases: number, rubrics: number): string =>
	[
		`Run ${count(cases, "case")} against ${agent}?`,
		cases === 1 ? "The case costs model calls." : "Each case costs model calls.",
		...(rubrics === 0
			? []
			: [
					`The ${rubrics === 1 ? "rubric asks" : `${rubrics} rubrics ask`} the decision model ${count(cases * rubrics, "question")}, and each question costs a model call too.`,
				]),
		"A run cannot be stopped once it has started.",
	].join(" ")

const StartRequest = Schema.Struct({
	set: Schema.String,
	setVersion: Schema.Finite,
	agent: Schema.String,
	version: Schema.Finite,
	key: Schema.String,
})
const Attempt = Schema.Struct({
	request: StartRequest,
	cases: Schema.Finite,
	rubrics: Schema.Finite,
})

const Message = UiSchema.TaggedEnum({
	ChoseAgent: { id: Schema.String },
	ChoseVersion: { value: Schema.String },
	MoreVersions: {},
	Reviewed: { version: Schema.Finite },
	Confirmed: {},
	Started: { run: Schema.String },
	Failed: { message: Schema.String, unknown: Schema.Boolean },
	Dismissed: {},
	Closed: {},
	SignedOut: {},
})
const Events = UiSchema.TaggedEnum({ Started: { run: Schema.String }, Closed: {}, SignedOut: {} })

class StartEvalRun extends Command.Service<StartEvalRun>()("dashboard/StartEvalRun", {
	args: StartRequest.fields,
	success: Message,
	invalidates: () => [EvalsChanged],
}) {
	static readonly layer = this.toLayer(({ set, setVersion, agent, version, key }) =>
		Effect.promise(async () => {
			try {
				const run = await apiRequest(evalRunsCreate, {
					body: {
						eval_set_id: set,
						eval_set_version: setVersion,
						agent_id: agent,
						agent_version: version,
					},
					idempotencyKey: key,
				})
				return Message.Started({ run: run.id })
			} catch (error) {
				return Message.Failed({
					message: errorMessage(error),
					unknown: !(error instanceof ApiError) || isTransientHttpStatus(error.status),
				})
			}
		}),
	)
}

export const EvalRunStart = Html.component({
	name: "EvalRunStart",
	props: Schema.Struct({
		set: Schema.String,
		setVersion: Schema.Finite,
		cases: Schema.Finite,
		rubrics: Schema.Finite,
		agent: Schema.String,
	}),
	model: Schema.Struct({
		agent: Schema.String,
		version: Schema.NullOr(Schema.Finite),
		/** The confirmed press: its key is kept while its answer is unknown, so that trying again pays once. */
		attempt: Schema.NullOr(Attempt),
		starting: Schema.Boolean,
		unknown: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		names: {
			query: AgentNames,
			args: ({ model }) => (model.agent === "" ? undefined : { ids: [model.agent] }),
		},
		versions: {
			query: ListVersions,
			args: ({ model }) => (model.agent === "" ? undefined : { id: model.agent }),
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => ({
			agent: props.agent,
			version: null,
			attempt: null,
			starting: false,
			unknown: false,
			error: null,
		}),
		update: {
			ChoseAgent: ($, { id }) =>
				$.model.attempt === null ? $.evolve({ agent: id, version: null, error: null }) : $.model,
			ChoseVersion: ($, { value }) =>
				$.model.attempt === null ? $.evolve({ version: Number(value), error: null }) : $.model,
			MoreVersions: ($) => $.loadMore("versions"),
			Reviewed: ($, { version }) => {
				const { set, setVersion, cases, rubrics } = $.props
				return $.evolve({
					attempt: {
						request: { set, setVersion, agent: $.model.agent, version, key: newIdempotencyKey() },
						cases,
						rubrics,
					},
					error: null,
				})
			},
			Confirmed: ($) => {
				const { attempt, starting } = $.model

				return attempt === null || starting
					? $.model
					: $.evolve({ starting: true, error: null }).run(StartEvalRun.make(attempt.request))
			},
			Started: ($, { run }) => $.emit(Events.Started({ run })),
			Failed: ($, { message, unknown }) =>
				$.evolve({
					starting: false,
					unknown,
					error: message,
					...(unknown ? {} : { attempt: null }),
				}),
			Dismissed: ($) =>
				$.model.starting ? $.model : $.evolve({ attempt: null, unknown: false, error: null }),
			Closed: ($) => ($.model.starting ? $.model : $.emit(Events.Closed())),
			SignedOut: ($) => $.emit(Events.SignedOut()),
		},
		view: (h, { agent, version, attempt, starting, unknown, error }) => {
			const versions = valueOf(h.queries.versions)
			const versionsError = errorOf(h.queries.versions)
			const chosen = version ?? versions?.items[0]?.version
			const name = valueOf(h.queries.names)?.[agent] ?? shortId(agent)
			return h.section
				.attrs({ "aria-label": "Run this eval set", tabindex: "-1", ...sx(styles.root) })
				.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
				.children(
					attempt === null
						? [
								SessionAgentFilter(h, {
									props: {
										selected: agent,
										includeArchived: false,
										empty: "Choose an agent",
										name,
									},
									onEmit: (event) =>
										event._tag === "Selected"
											? Message.ChoseAgent({ id: event.id })
											: Message.SignedOut(),
								}),
								agent === ""
									? null
									: Field(
											h,
											{ id: "eval-run-version", label: "Agent version", style: styles.field },
											(attrs) => [
												Select(h)
													.attrs(attrs)
													.disabled(versions === undefined)
													.value(chosen === undefined ? "" : String(chosen))
													.on("change", ({ value }) => Message.ChoseVersion({ value }))
													.children(
														versions === undefined
															? h.option.attr("value", "").children("Loading versions…")
															: versions.items.map((row, index) =>
																	h.option
																		.key(String(row.version))
																		.attr("value", String(row.version))
																		.children(
																			index === 0 ? `v${row.version} (current)` : `v${row.version}`,
																		),
																),
													),
											],
										),
								versionsError === undefined ? null : Callout(h, "error", [versionsError.message]),
								versions === undefined || versions.more._tag === "End"
									? null
									: Button(h, { variant: "outline", size: "sm" })
											.disabled(versions.more._tag === "Loading")
											.on("click", Message.MoreVersions())
											.children("Load older versions"),
								error === null ? null : Callout(h, "error", [error]),
								h.div.attrs(sx(styles.actions)).children(
									Button(h)
										.disabled(chosen === undefined)
										.on("click", () =>
											chosen === undefined ? undefined : Message.Reviewed({ version: chosen }),
										)
										.children("Continue"),
									Button(h, { variant: "ghost" }).on("click", Message.Closed()).children("Cancel"),
								),
							]
						: [
								error === null
									? null
									: Callout(h, "error", [
											unknown
												? `${error} The run may have started. Try again: you get that run, not a second one. Before you cancel, look for it in the runs below.`
												: error,
										]),
								ConfirmAction(h, {
									id: "eval-run",
									label: starting ? "Starting…" : unknown ? "Try again" : "Start run",
									description: runCostNotice(
										`${name} v${attempt.request.version}`,
										attempt.cases,
										attempt.rubrics,
									),
									pending: starting,
									confirm: Message.Confirmed(),
									cancel: Message.Dismissed(),
								}),
							],
				)
		},
	})
	.pipe(Component.provide([AgentNames.layer, ListVersions.layer, StartEvalRun.layer]))
