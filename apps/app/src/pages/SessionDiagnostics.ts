import { SessionEventFields } from "@checkfu/sdk/Schemas"
import type { SessionEventType } from "@checkfu/sdk/Schemas"
import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { AGENT_HARNESSES, isAgentHarness } from "@checkfu/sdk/AgentInput"
import { Description, DescriptionList } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema } from "effect"
import { sessionDetails } from "../session-details-api.ts"
import { apiRequest, errorMessage } from "../api.ts"
import { listModels } from "../model-search-api.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import {
	EventPage,
	LiveEvent,
	ReadSession,
	SessionKey,
	SessionSnapshot,
} from "../effect-ui/SessionData.ts"
import { agentEffortLabels, harnessLabel, harnessLabels } from "../harness-labels.ts"
import { sessionModelId } from "../session-summary.ts"
import { downloadSessionTrace, loadSessionTrace } from "../session-diagnostics.ts"
import { sessionRecordedEventsTriggerId } from "../session-navigation.ts"
import { modelRequestsOf } from "../session-model-requests.ts"
import { toolElapsedOf } from "../session-timing.ts"
import { toolCallsOf } from "../tool-calls.ts"
import { SessionToolCall } from "./SessionToolCall.ts"
import { SessionDeletion } from "./SessionDeletion.ts"

const styles = stylex.create({
	section: {
		minWidth: 0,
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
	events: { border: `1px solid ${color.border}`, borderRadius: radius.md },
	eventSummary: { cursor: "pointer", padding: space.lg, fontWeight: 500 },
	eventPanel: { borderTop: `1px solid ${color.border}`, padding: space.lg },
	instructions: { overflowWrap: "anywhere" },
	eventRows: { display: "grid", gap: space.half },
	eventButton: {
		width: "100%",
		minWidth: 0,
		height: "auto",
		flexDirection: "column",
		alignItems: "start",
		gap: space.half,
		paddingBlock: space.sm,
		textAlign: "start",
	},
	eventText: {
		maxWidth: "100%",
		overflow: "hidden",
		textOverflow: "ellipsis",
		whiteSpace: "nowrap",
	},
	eventPayload: {
		maxHeight: "20rem",
		overflow: "auto",
		borderRadius: radius.md,
		backgroundColor: `color-mix(in oklab, ${color.muted} 20%, transparent)`,
		padding: space.lg,
	},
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
				...(await listModels(value, harness, Option.getOrUndefined(cursor), signal)),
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
				await sessionDetails.selectRuntime(sessionId, { harness, model })
				return null
			} catch (error) {
				return errorMessage(error)
			}
		}),
	)
}
const newSessionHref = "/sessions/new"

const RuntimeMessage = UiSchema.TaggedEnum({
	OpenNewSession: {},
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
	props: Schema.Struct({
		...SessionKey,
		...Runtime,
		available: Schema.Boolean,
		usesSavedCredential: Schema.Boolean,
	}),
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
				model.active ? { value: model.model.trim(), harness: model.harness } : undefined,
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
			OpenNewSession: ($) => $.run(Navigate.make({ href: newSessionHref })),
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
			const { available, harness, model: original, usesSavedCredential } = h.props
			const canChange =
				model.model.trim() !== "" && (model.harness !== harness || model.model.trim() !== original)
			const options = valueOf(h.queries.models)
			const problem =
				errorOf(h.queries.models) ??
				(options?.more._tag === "Failed" ? options.more.error : undefined)
			const list = h.id("model-suggestions")
			const providerHint = h.id("saved-model-provider")
			return h.details.attrs(sx(styles.stack)).children(
				h.summary.attrs(sx(styles.summary)).children("Change harness or model"),
				h.form
					.attrs(sx(styles.stack))
					.on("submit", RuntimeMessage.Change())
					.children(
						usesSavedCredential
							? h.p
									.attrs({ id: providerHint, ...sx(ui.hint) })
									.children(
										"Choose a model from the same provider as the credential on this Session’s pinned Agent version. To use a different credential or provider, ",
										routeLink(h, newSessionHref, RuntimeMessage.OpenNewSession())
											.attrs(sx(ui.underlined))
											.children("start a new Session"),
										" with an Agent configured for the model and credential you want.",
									)
							: null,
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
										description:
											model.harness === "custom"
												? usesSavedCredential
													? "Choose or enter a Checkfu-managed model ID."
													: "Enter your harness model ID or choose a Checkfu-managed model."
												: "Choose a suggestion or enter a model ID configured for this deployment.",
									},
									(attrs) => [
										Input(h, { style: ui.code })
											.attrs({
												...attrs,
												"aria-describedby": usesSavedCredential
													? `${attrs["aria-describedby"]} ${providerHint}`
													: attrs["aria-describedby"],
												required: "",
												autocomplete: "off",
												list,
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

const isEventType = (type: string): type is SessionEventType =>
	Object.hasOwn(SessionEventFields, type)
const eventTypes = Object.keys(SessionEventFields).filter(isEventType).sort()
const EventFilter = Schema.Literals(["", "tools", "model", ...eventTypes])
const toolEventTypes = [
	"agent.tool_use",
	"agent.tool_result",
	"agent.mcp_tool_use",
	"agent.mcp_tool_result",
	"agent.custom_tool_use",
	"user.custom_tool_result",
	"user.tool_confirmation",
] as const
const modelEventTypes = ["span.model_request_start", "span.model_request_end"] as const
const EventArgs = {
	...SessionKey,
	filter: EventFilter,
	cursor: Schema.NullOr(Schema.String),
	revision: Schema.Int,
}
class ReadEvents extends Query.Service<ReadEvents>()("dashboard/ReadDiagnosticEvents", {
	args: EventArgs,
	success: EventPage,
	error: CollectionError,
	staleTime: "Infinity",
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ sessionId, filter, cursor }) =>
		Effect.tryPromise({
			try: (signal) => {
				const types =
					filter === "tools"
						? toolEventTypes
						: filter === "model"
							? modelEventTypes
							: filter === ""
								? undefined
								: [filter]
				return apiRequest("sessions.events.list", {
					path: { session_id: sessionId },
					query: {
						order: "desc",
						limit: 20,
						...(types === undefined ? {} : { types }),
						...(cursor === null ? {} : { page: cursor }),
					},
					signal,
				})
			},
			catch: collectionError,
		}),
	)
}
class RefreshDetails extends Command.Service<RefreshDetails>()(
	"dashboard/RefreshDiagnosticSession",
	{
		args: SessionKey,
		invalidates: (args) => [ReadSession.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const EventMessage = UiSchema.TaggedEnum({
	Select: { id: Schema.String },
})
const eventPreview = (event: JsonSessionEvent) => {
	if (event.type !== "user.message" && event.type !== "agent.message") {
		return ""
	}
	const block = event.content.find(({ type }) => type === "text")
	return block?.type === "text" ? block.text.trim().replace(/^(.{120}).+$/su, "$1…") : ""
}

const EventRows = Html.component({
	name: "DiagnosticEventRows",
	props: Schema.Struct({ events: Schema.Array(LiveEvent) }),
	model: Schema.NullOr(Schema.String),
	message: EventMessage,
	restore: false,
}).make({
	init: () => null,
	update: { Select: ($, { id }) => ($.model === id ? null : id) },
	view: (h, selectedId) => {
		const rows = h.props.events
		return rows.length === 0
			? h.p.attrs(sx(ui.hint)).children("No matching events.")
			: h.ol.attrs({ "aria-label": "Matching events", ...sx(styles.eventRows) }).children(
					rows.map((event) => {
						const selected = event.id === selectedId
						const preview = eventPreview(event)
						return h.li.key(event.id).children(
							Button(h, {
								size: "sm",
								variant: selected ? "outline" : "ghost",
								style: styles.eventButton,
							})
								.attr("aria-expanded", selected ? "true" : "false")
								.on("click", EventMessage.Select({ id: event.id }))
								.children(
									h.span.attrs(sx(styles.eventText)).children(`#${event.seq} ${event.type}`),
									preview === ""
										? null
										: h.span.attrs(sx(ui.controlHint, styles.eventText)).children(preview),
								),
							selected
								? h.pre
										.attrs({
											"aria-label": "Selected event JSON",
											tabindex: "0",
											...sx(ui.codeSmall, styles.eventPayload),
										})
										.children(JSON.stringify(event, null, 2))
								: null,
						)
					}),
				)
	},
})

const failedToolId = (event: JsonSessionEvent): string | undefined => {
	switch (event.type) {
		case "agent.tool_result":
		case "agent.mcp_tool_result":
			return event.is_error || event.rejected !== undefined
				? "mcp_tool_use_id" in event
					? (event.mcp_tool_use_id ?? event.tool_use_id)
					: event.tool_use_id
				: undefined
		case "user.custom_tool_result":
			return event.is_error === true ? event.custom_tool_use_id : undefined
		case "user.tool_confirmation":
			return event.result === "deny" ? event.tool_use_id : undefined
		default:
			return undefined
	}
}

const ToolIssues = Html.component({
	name: "SessionToolIssues",
	props: Schema.Struct({ events: Schema.Array(LiveEvent) }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: {},
	view: (h) => {
		const { events } = h.props
		const toolCallsOfPage = toolCallsOf(events)
		const calls = [...toolCallsOfPage.calls.values()]
			.filter(({ status }) => status === "error" || status === "rejected" || status === "denied")
			.reverse()
		const unpaired = events.filter((event) => {
			const id = failedToolId(event)
			return id !== undefined && !toolCallsOfPage.calls.has(id)
		})
		if (calls.length === 0 && unpaired.length === 0) {
			return h.span.attr("hidden", "").children()
		}
		const elapsed = toolElapsedOf(events)
		const count = calls.length + unpaired.length
		return h.details.attrs(sx(styles.events)).children(
			h.summary
				.attrs(sx(ui.body, styles.eventSummary))
				.children(`${count} tool ${count === 1 ? "call" : "calls"} to review on this page`),
			h.section
				.attrs({ "aria-label": "Tool calls to review", ...sx(styles.stack, styles.eventPanel) })
				.children(
					h.ol.attrs(sx(styles.eventRows)).children(
						calls.map((call) =>
							h.li.key(call.id).children(
								SessionToolCall(h, {
									props: { call, elapsed: elapsed.get(call.id) ?? null, answer: null },
								}),
							),
						),
					),
					unpaired.length === 0
						? null
						: [
								h.p
									.attrs(sx(ui.hint))
									.children("These results have no corresponding tool start on this page."),
								EventRows(h, { props: { events: unpaired } }),
							],
				),
		)
	},
})

const Message = UiSchema.TaggedEnum({
	Refresh: {},
	Retry: {},
	Export: {},
	Exported: { error: Schema.NullOr(Schema.String) },
	Filter: { value: EventFilter },
	Older: {},
	Newer: {},
})
class ExportTrace extends Command.Service<ExportTrace>()("dashboard/ExportSessionTrace", {
	args: SessionKey,
	success: Message,
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.promise(async (signal) => {
			try {
				const trace = await loadSessionTrace(sessionId, signal)
				signal.throwIfAborted()
				downloadSessionTrace(trace)
				return Message.Exported({ error: null })
			} catch (error) {
				return Message.Exported({ error: errorMessage(error) })
			}
		}),
	)
}

export const SessionDiagnostics = Html.component({
	name: "SessionDiagnostics",
	props: Schema.Struct({
		session: SessionSnapshot,
		canChange: Schema.Boolean,
		returnHref: Schema.String,
		eventView: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({
		filter: EventFilter,
		cursors: Schema.Array(Schema.String),
		revision: Schema.Int,
		exporting: Schema.Boolean,
		exportError: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		events: {
			query: ReadEvents,
			args: ({ props: { session }, model }) => ({
				sessionId: session.id,
				filter: model.filter,
				cursor: model.cursors.at(-1) ?? null,
				revision: model.revision,
			}),
			restore: false,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({ filter: "", cursors: [], revision: 0, exporting: false, exportError: null }),
		update: {
			Filter: ($, { value }) => $.evolve({ filter: value, cursors: [] }),
			Refresh: ($) =>
				$.evolve({ cursors: [], revision: $.model.revision + 1 }).run(
					RefreshDetails.make({ sessionId: $.props.session.id }),
				),
			Retry: ($) => $.evolve({ revision: $.model.revision + 1 }),
			Older: ($) => {
				const next = valueOf($.queries.events)?.next_page
				return next === undefined ||
					next === null ||
					next.trim() === "" ||
					$.model.cursors.includes(next)
					? $.model
					: $.evolve({ cursors: [...$.model.cursors, next] })
			},
			Newer: ($) => $.evolve({ cursors: $.model.cursors.slice(0, -1) }),
			Export: ($) =>
				$.model.exporting
					? $.model
					: $.evolve({ exporting: true, exportError: null }).run(
							ExportTrace.make({ sessionId: $.props.session.id }),
						),
			Exported: ($, { error }) => $.evolve({ exporting: false, exportError: error }),
		},
		view: (h, { filter, cursors, exporting, exportError }) => {
			const result = valueOf(h.queries.events)
			const problem = errorOf(h.queries.events)
			const next = result?.next_page
			const blocked =
				next !== undefined && next !== null && (next.trim() === "" || cursors.includes(next))
			const events = result?.data.toSorted((left, right) => left.seq - right.seq) ?? []
			const requests = modelRequestsOf(events)
			const session = h.props.session
			const usage = session.usage
			const runtime = session.runtime ?? session.agent
			const harness = runtime.harness
			const model = sessionModelId(session)
			const { effort, system } = session.overrides ?? {}
			const recordedEvents = h.section
				.attrs({
					"aria-label": "Recorded events",
					...sx(styles.stack, !h.props.eventView && styles.eventPanel),
				})
				.children(
					Field(h, { id: "session-recorded-event-type", label: "Event type" }, (attrs) => [
						Select(h)
							.attrs(attrs)
							.value(filter)
							.on("change", ({ value }) =>
								Schema.is(EventFilter)(value) ? Message.Filter({ value }) : undefined,
							)
							.children(
								h.option.attr("value", "").children("All event types"),
								h.option.attr("value", "tools").children("Tool activity"),
								h.option.attr("value", "model").children("Model request spans"),
								eventTypes.map((type) => h.option.key(type).attr("value", type).children(type)),
							),
					]),
					h.queries.events.waiting
						? h.p.attr("role", "status").children("Loading recorded events…")
						: null,
					problem === undefined
						? null
						: [
								Callout(h, "error", [problem.message]),
								Button(h, { size: "sm", variant: "outline" })
									.on("click", Message.Retry())
									.children("Retry events"),
							],
					result === undefined
						? null
						: EventRows(h, {
								key: JSON.stringify([filter, cursors.at(-1)]),
								props: { events: [...events].reverse() },
							}),
					blocked
						? Callout(h, "error", [
								"The event history repeated a page. Refresh details to start again.",
							])
						: null,
					cursors.length === 0 && (next === undefined || next === null)
						? null
						: h.div.attrs(sx(styles.row)).children(
								Button(h, { size: "sm", variant: "outline" })
									.disabled(cursors.length === 0)
									.on("click", Message.Newer())
									.children("Newer events"),
								h.span.attrs(sx(ui.body)).children(`Page ${cursors.length + 1}`),
								Button(h, { size: "sm", variant: "outline" })
									.disabled(
										h.queries.events.waiting || next === undefined || next === null || blocked,
									)
									.on("click", Message.Older())
									.children("Older events"),
							),
				)
			const activity =
				result === undefined
					? null
					: [
							h.p
								.attrs(sx(ui.hint))
								.children(
									events.length === 0
										? "No recorded events on this page."
										: `${events.length} recorded events on this page through sequence ${events.at(-1)?.seq}.`,
								),
							ToolIssues(h, { key: JSON.stringify([filter, cursors.at(-1)]), props: { events } }),
							h.h3.attrs(sx(ui.label)).children("Model request spans"),
							h.p
								.attrs(sx(ui.hint))
								.children(
									"Spans shown use the events on this page. Elapsed time can include tool calls.",
								),
							requests.length === 0
								? h.p.attrs(sx(ui.hint)).children("No model request starts on this page.")
								: h.ol.attrs(sx(styles.requests)).children(
										requests.map((request) =>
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
															? "Completion absent from this page"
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
						]
			const toolbar = h.div.attrs(sx(styles.toolbar)).children(
				h.h2
					.attrs(sx(ui.label))
					.attr("tabindex", h.props.eventView ? "-1" : undefined)
					.onMount(
						FocusOnMount({
							enabled: h.props.eventView === true,
							onlyWhenUnfocused: true,
							fromId: sessionRecordedEventsTriggerId,
						}),
					)
					.children(h.props.eventView ? "Recorded events" : "Session details"),
				h.div.attrs(sx(styles.row)).children(
					Button(h, { size: "sm", variant: "outline" })
						.disabled(h.queries.events.waiting)
						.on("click", Message.Refresh())
						.children(h.props.eventView ? "Refresh events" : "Refresh details"),
					Button(h, { size: "sm", variant: "outline" })
						.disabled(exporting)
						.on("click", Message.Export())
						.children(exporting ? "Exporting trace…" : "Export trace"),
				),
			)
			if (h.props.eventView) {
				return h.section
					.attrs({ "aria-label": "Session activity", ...sx(styles.section) })
					.children(
						toolbar,
						exportError === null ? null : Callout(h, "error", [exportError]),
						recordedEvents,
						activity,
					)
			}
			return h.section.attrs({ "aria-label": "Session details", ...sx(styles.section) }).children(
				toolbar,
				DescriptionList(h, [
					...Description(h, "Harness", [harnessLabel(harness)]),
					...Description(h, "Model", [model]),
					...(effort === undefined
						? []
						: Description(h, "Session reasoning effort", [agentEffortLabels[effort]])),
					...(system === null ? Description(h, "Session instructions", ["None"]) : []),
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
				system === undefined || system === null
					? null
					: h.details
							.attrs(sx(styles.events))
							.children(
								h.summary.attrs(sx(styles.eventSummary)).children("Session instructions"),
								h.p
									.attrs(sx(styles.eventPanel, ui.body, ui.preserveLines, styles.instructions))
									.children(system),
							),
				session.archived_at !== null || session.status === "terminated" || !isAgentHarness(harness)
					? null
					: RuntimeSettings(h, {
							key: `${harness}/${model}`,
							props: {
								sessionId: session.id,
								harness,
								model,
								available: h.props.canChange,
								usesSavedCredential: (session.agent.model.provider_credential_id ?? "") !== "",
							},
						}),
				exportError === null ? null : Callout(h, "error", [exportError]),
				SessionDeletion(h, { props: { sessionId: session.id, returnHref: h.props.returnHref } }),
				h.details
					.attrs(sx(styles.events))
					.children(
						h.summary.attrs(sx(ui.body, styles.eventSummary)).children("Recorded events"),
						recordedEvents,
					),
				activity,
			)
		},
	})
	.pipe(Component.provide([ReadEvents.layer, RefreshDetails.layer, ExportTrace.layer]))
