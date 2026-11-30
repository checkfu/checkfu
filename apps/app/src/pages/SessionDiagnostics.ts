import { AGENT_HARNESSES, isAgentHarness } from "@checkfu/sdk/AgentInput"
import { Description, DescriptionList } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { checkfu, errorMessage } from "../api.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ReadSession, SessionKey, SessionSnapshot } from "../effect-ui/SessionData.ts"
import { harnessLabel, harnessLabels } from "../harness-labels.ts"
import { downloadSessionTrace, loadSessionTrace } from "../session-diagnostics.ts"
import type { SessionTrace } from "../session-diagnostics.ts"
import { modelRequestsOf } from "../session-timing.ts"

const styles = stylex.create({
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.lg,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.xl,
	},
	stack: { display: "flex", flexDirection: "column", rowGap: space.md },
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
	toolbar: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
	},
	summary: { cursor: "pointer", fontWeight: 500 },
	requests: { border: `1px solid ${color.border}`, borderRadius: radius.md },
	request: {
		display: "flex",
		flexWrap: "wrap",
		justifyContent: "space-between",
		gap: space.md,
		padding: space.lg,
		borderBottomWidth: { default: 1, ":last-child": 0 },
		borderBottomStyle: "solid",
		borderBottomColor: color.border,
	},
})

const Harness = Schema.Literals(AGENT_HARNESSES)
const Runtime = { harness: Harness, model: Schema.String }
const Suggestions = { value: Schema.String, harness: Harness }
class FindModels extends Query.InfiniteService<FindModels>()("dashboard/FindSessionModels", {
	args: Suggestions,
	page: Schema.Struct({
		data: Schema.Array(Schema.Struct({ id: Schema.String })),
		next_page: Schema.NullOr(Schema.String),
		cursor: Schema.NullOr(Schema.String),
	}),
	items: (page) => page.data,
	key: (model) => model.id,
	cursor: Schema.String,
	next: (page, pages) =>
		Option.fromUndefinedOr(
			page.next_page === null ||
				page.next_page.trim() === "" ||
				pages.some(({ cursor }) => cursor === page.next_page)
				? undefined
				: page.next_page,
		),
	error: CollectionError,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(({ value, harness }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => ({
				...(await checkfu.models.list(value, harness, Option.getOrUndefined(cursor), signal)),
				cursor: Option.getOrNull(cursor),
			}),
			catch: collectionError,
		}),
	)
}
class ChangeRuntime extends Command.Service<ChangeRuntime>()("dashboard/ChangeSessionRuntime", {
	args: { ...SessionKey, ...Runtime },
	success: Schema.NullOr(Schema.String),
	invalidates: ({ sessionId }) => [ReadSession.entry({ sessionId })],
}) {
	static readonly layer = this.toLayer(({ sessionId, harness, model }) =>
		Effect.promise(async () => {
			try {
				await checkfu.sessions.selectRuntime(sessionId, { harness, model })
				return null
			} catch (error) {
				return errorMessage(error)
			}
		}),
	)
}
const RuntimeMessage = UiSchema.TaggedEnum({
	Harness: { value: Harness },
	Model: { value: Schema.String },
	Focus: {},
	Retry: {},
	More: {},
	Change: {},
	Changed: { error: Schema.NullOr(Schema.String) },
})

const RuntimeSettings = Html.component({
	name: "SessionRuntimeSettings",
	props: Schema.Struct({ ...SessionKey, ...Runtime, available: Schema.Boolean }),
	model: Schema.Struct({
		...Runtime,
		active: Schema.Boolean,
		pending: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: RuntimeMessage,
	restore: false,
	queries: {
		models: {
			query: FindModels,
			args: ({ model }) =>
				model.active && model.harness !== "custom"
					? { value: model.model.trim(), harness: model.harness }
					: undefined,
			dropPrevious: true,
			restore: false,
		},
	},
})
	.make({
		init: ({ props }) => ({
			harness: props.harness,
			model: props.model,
			active: false,
			pending: false,
			error: null,
		}),
		update: {
			Harness: ($, { value }) =>
				$.evolve({ harness: value, model: value === $.props.harness ? $.props.model : "" }),
			Model: ($, { value }) => $.evolve({ model: value }),
			Focus: ($) => ($.model.active ? $.model : $.evolve({ active: true })),
			Retry: ($) =>
				valueOf($.queries.models)?.more._tag === "Failed"
					? $.loadMore("models")
					: $.reset("models"),
			More: ($) => $.loadMore("models"),
			Change: ($) => {
				const { props, model } = $
				const id = model.model.trim()
				if (
					!props.available ||
					model.pending ||
					id === "" ||
					(model.harness === props.harness && id === props.model)
				) {
					return model
				}
				return $.evolve({ pending: true, error: null }).run(
					Command.map(
						ChangeRuntime.make({ sessionId: props.sessionId, harness: model.harness, model: id }),
						(error) => RuntimeMessage.Changed({ error }),
					),
				)
			},
			Changed: ($, { error }) => $.evolve({ pending: false, error }),
		},
		view: (h, model) => {
			const { available, harness, model: original } = h.props
			const canChange =
				model.model.trim() !== "" && (model.harness !== harness || model.model.trim() !== original)
			const options = valueOf(h.queries.models)
			const problem =
				errorOf(h.queries.models) ??
				(options?.more._tag === "Failed" ? options.more.error : undefined)
			const list = h.id("model-suggestions")
			return h.details.attrs(sx(styles.stack)).children(
				h.summary.attrs(sx(styles.summary)).children("Change harness or model"),
				h.form
					.attrs(sx(styles.stack))
					.on("submit", RuntimeMessage.Change())
					.children(
						h.fieldset
							.attrs(sx(styles.stack))
							.disabled(model.pending || !available)
							.children(
								Field(h, { id: h.id("harness"), label: "Harness" }, (attrs) => [
									Select(h)
										.attrs(attrs)
										.value(model.harness)
										.on("change", ({ value }) =>
											isAgentHarness(value) ? RuntimeMessage.Harness({ value }) : undefined,
										)
										.children(
											AGENT_HARNESSES.map((value) =>
												h.option.key(value).attr("value", value).children(harnessLabels[value]),
											),
										),
								]),
								Field(
									h,
									{
										id: h.id("model"),
										label: "Model",
										...(model.harness === "custom"
											? {}
											: {
													description:
														"Choose a suggestion or enter a model ID configured for this deployment.",
												}),
									},
									(attrs) => [
										Input(h, { style: ui.code })
											.attrs({
												...attrs,
												required: "",
												autocomplete: "off",
												list: model.harness === "custom" ? undefined : list,
											})
											.value(model.model)
											.on("focusin", RuntimeMessage.Focus())
											.on("input", ({ value }) => RuntimeMessage.Model({ value })),
									],
								),
								h.datalist
									.attr("id", list)
									.children(options?.items.map(({ id }) => h.option.key(id).attr("value", id))),
								problem === undefined
									? null
									: Callout(h, "error", [
											"Could not load model suggestions. ",
											Button(h, { size: "sm", variant: "outline" })
												.on("click", RuntimeMessage.Retry())
												.children("Retry"),
										]),
								options === undefined || options.more._tag === "End"
									? null
									: Button(h, { size: "sm", variant: "ghost" })
											.disabled(options.more._tag === "Loading")
											.on("click", RuntimeMessage.More())
											.children("Load more models"),
								Button(h, { size: "sm", type: "submit" })
									.disabled(!canChange)
									.children("Use for future turns"),
							),
						available
							? null
							: h.p
									.attrs(sx(ui.hint))
									.children("Finish the current turn before changing its runtime."),
						model.error === null ? null : Callout(h, "error", [model.error]),
					),
			)
		},
	})
	.pipe(Component.provide([FindModels.layer, ChangeRuntime.layer]))

const Trace = Schema.declare<SessionTrace>(
	(value): value is SessionTrace =>
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		value.type === "session_trace",
)
class ReadTrace extends Query.Service<ReadTrace>()("dashboard/ReadSessionTrace", {
	args: SessionKey,
	success: Trace,
	error: CollectionError,
	staleTime: "Infinity",
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: (signal) => loadSessionTrace(sessionId, signal),
			catch: collectionError,
		}),
	)
}

class RefreshTrace extends Command.Service<RefreshTrace>()("dashboard/RefreshSessionTrace", {
	args: SessionKey,
	invalidates: (args) => [ReadTrace.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

class ExportTrace extends Command.Service<ExportTrace>()("dashboard/ExportSessionTrace", {
	args: { trace: Trace },
}) {
	static readonly layer = this.toLayer(({ trace }) =>
		Effect.sync(() => downloadSessionTrace(trace)),
	)
}

const Message = UiSchema.TaggedEnum({
	Refresh: {},
	Export: {},
	Page: { direction: Schema.Literals([-1, 1]) },
})
const PAGE_SIZE = 50
export const SessionDiagnostics = Html.component({
	name: "SessionDiagnostics",
	props: Schema.Struct({ session: SessionSnapshot, canChange: Schema.Boolean }),
	model: Schema.Int,
	message: Message,
	restore: false,
	queries: {
		trace: {
			query: ReadTrace,
			args: ({ props: { session } }) => ({ sessionId: session.id }),
			restore: false,
		},
	},
})
	.make({
		init: () => 0,
		update: {
			Refresh: ($) => $.set(0).run(RefreshTrace.make({ sessionId: $.props.session.id })),
			Export: ($) => {
				const trace = valueOf($.queries.trace)
				return trace === undefined || $.queries.trace.waiting
					? $.model
					: $.run(ExportTrace.make({ trace }))
			},
			Page: ($, { direction }) => $.model + direction,
		},
		view: (h, page) => {
			const trace = valueOf(h.queries.trace)
			const problem = errorOf(h.queries.trace)
			const requests = trace === undefined ? [] : modelRequestsOf(trace.events)
			const session = h.props.session
			const usage = trace?.session.usage ?? session.usage
			const runtime = session.runtime ?? session.agent
			const harness = runtime.harness
			const model = runtime.model.id
			return h.section.attrs({ "aria-label": "Session details", ...sx(styles.section) }).children(
				h.div.attrs(sx(styles.toolbar)).children(
					h.h2.attrs(sx(ui.label)).children("Session details"),
					h.div.attrs(sx(styles.row)).children(
						Button(h, { size: "sm", variant: "outline" })
							.disabled(h.queries.trace.waiting)
							.on("click", Message.Refresh())
							.children("Refresh details"),
						Button(h, { size: "sm", variant: "outline" })
							.disabled(trace === undefined || h.queries.trace.waiting)
							.on("click", Message.Export())
							.children("Export trace"),
					),
				),
				DescriptionList(h, [
					...Description(h, "Harness", [harnessLabel(harness)]),
					...Description(h, "Model", [model]),
					...Description(h, "Agent version", [String(session.agent.version)]),
					...Description(h, "Input tokens", [usage.input_tokens.toLocaleString()]),
					...Description(h, "Output tokens", [usage.output_tokens.toLocaleString()]),
					...Description(h, "Cache read tokens", [
						(usage.cache_read_input_tokens ?? 0).toLocaleString(),
					]),
					...Description(h, "Cache write tokens", [
						(usage.cache_creation_input_tokens ?? 0).toLocaleString(),
					]),
				]),
				session.archived_at !== null || session.status === "terminated" || !isAgentHarness(harness)
					? null
					: RuntimeSettings(h, {
							key: `${harness}/${model}`,
							props: { sessionId: session.id, harness, model, available: h.props.canChange },
						}),
				trace === undefined && problem === undefined
					? h.p.attr("role", "status").children("Loading event history…")
					: null,
				problem === undefined ? null : Callout(h, "error", [problem.message]),
				trace === undefined
					? null
					: [
							h.p
								.attrs(sx(ui.hint))
								.children(
									`${trace.events.length.toLocaleString()} events through sequence ${trace.through_seq}. Refresh to include newer events.`,
								),
							h.h3.attrs(sx(ui.label)).children("Model request spans"),
							h.p
								.attrs(sx(ui.hint))
								.children(
									"Elapsed time covers the recorded harness work and can include tool calls.",
								),
							requests.length === 0
								? h.p.attrs(sx(ui.hint)).children("No model request timings were recorded.")
								: h.ol.attrs(sx(styles.requests)).children(
										requests.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((request) =>
											h.li
												.key(request.id)
												.attrs(sx(styles.request))
												.children(
													h.div.children(
														h.p.attrs(sx(ui.codeSmall)).children(request.id),
														request.started === null
															? "Start time unavailable"
															: h.time
																	.attr("datetime", request.started)
																	.children(new Date(request.started).toLocaleString()),
													),
													h.span.children(
														!request.completed
															? "No completion recorded"
															: request.failed
																? "Error recorded"
																: request.failed === null
																	? "Outcome unavailable"
																	: "Completed",
														request.elapsed_ms === null
															? ""
															: ` · ${(request.elapsed_ms / 1000).toLocaleString()} s`,
													),
												),
										),
									),
							requests.length <= PAGE_SIZE
								? null
								: h.div.attrs(sx(styles.row)).children(
										Button(h, { size: "sm", variant: "outline" })
											.disabled(page === 0)
											.on("click", Message.Page({ direction: -1 }))
											.children("Previous requests"),
										h.span
											.attrs(sx(ui.body))
											.children(`Page ${page + 1} of ${Math.ceil(requests.length / PAGE_SIZE)}`),
										Button(h, { size: "sm", variant: "outline" })
											.disabled((page + 1) * PAGE_SIZE >= requests.length)
											.on("click", Message.Page({ direction: 1 }))
											.children("Next requests"),
									),
						],
			)
		},
	})
	.pipe(Component.provide([ReadTrace.layer, RefreshTrace.layer, ExportTrace.layer]))
