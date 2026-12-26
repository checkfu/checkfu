import type { JsonSession, JsonSessionEvent, SessionMessagePreview } from "@checkfu/sdk/client"
import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component } from "effect/ui"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import type { AnswerEdit, AnswerKind } from "../effect-ui/SessionActions.ts"
import { captureTurnOf } from "../session-capture.ts"
import { sessionPath, sessionToolAnchor } from "../session-navigation.ts"
import { toolElapsedOf, turnElapsedOf } from "../session-timing.ts"
import type { ToolCalls } from "../tool-calls.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const SessionError = Component.lazy("SessionError", () =>
	import("./SessionError.ts").then((module) => module.SessionError),
)
const SessionToolCall = Component.lazy("SessionToolCall", () =>
	import("./SessionToolCall.ts").then((module) => module.SessionToolCall),
)
const SessionTurnInspector = Component.lazy("SessionTurnInspector", () =>
	import("./SessionTurnInspector.ts").then((module) => module.SessionTurnInspector),
)
const CopyReply = Component.lazy("CopyReply", () =>
	import("@checkfu/ui/clipboard").then((module) => module.CopyButton),
)

const styles = stylex.create({
	sender: { textTransform: "none" },
	list: { display: "flex", flexDirection: "column", rowGap: space.page, overflowWrap: "anywhere" },
	latest: { scrollMarginBlockEnd: "12rem" },
	turnFooter: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
	stack: { display: "flex", flexDirection: "column", rowGap: space.xs },
	body: { fontSize: font.sm, lineHeight: 1.625, whiteSpace: "pre-wrap" },
	panel: {
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		paddingInline: space.xl,
		paddingBlock: space.lg,
	},
	highlight: {
		backgroundColor: color.yellowSurface,
		color: color.yellow,
	},
	description: {
		marginTop: space.md,
		display: "block",
		fontSize: font.control,
		color: color.mutedText,
	},
})

export interface AnswerView<M> {
	readonly fields: Readonly<Record<string, string>>
	readonly draft: string
	readonly failed: boolean
	readonly selection: ReadonlyArray<string>
	readonly disabled: boolean
	readonly error: string | null
	readonly edited: (edit: AnswerEdit) => M
	readonly send: (kind: AnswerKind, reply?: string) => M
}
interface ToolReview {
	readonly id: string
	readonly request: number
}

type BudgetStop = NonNullable<
	Extract<JsonSessionEvent, { readonly type: "session.status_idle" }>["budget_stop"]
>

const budgetStopDescription = ({ reason, budget }: BudgetStop): string => {
	if (budget === null) {
		return reason === "limit_reached"
			? "The spend limit of this session, its run or its parent session was reached. A run's limit also counts requests of unknown cost, at the most they were expected to cost. Raise the session's limit if it has one, then send a message to continue; a run's limit ends with the run."
			: "A request of unknown price ran under this session's spend limit."
	}
	const named = `The ${budget.scope_kind} budget “${budget.name}”`
	return `${
		reason === "limit_reached"
			? `${named} reached its hard limit.`
			: `${named} stopped it: a request of unknown price settled under it this window.`
	} Raise its limit or pause it on the Budgets page, then send a message to continue.`
}

const textOf = (
	content: ReadonlyArray<{ readonly type: string; readonly text?: string }>,
	separator = "",
) => content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join(separator)

export const TranscriptMatchRef = Html.ref("SessionDetail.transcriptMatch", "mark")
export const LatestTranscriptMessage = Html.ref("SessionDetail.latestMessage", "li")

export const latestTranscriptMessage = (events: ReadonlyArray<JsonSessionEvent>) =>
	events.findLast((event) => event.type === "agent.message" || event.type === "user.message")

interface TranscriptMatch {
	readonly seq: number
	readonly offset: number
	readonly length: number
}

const messageText = (event: JsonSessionEvent): string | undefined => {
	switch (event.type) {
		case "user.message":
			return textOf(event.content, "\n")
		case "agent.message":
			return textOf(event.content)
		default:
			return undefined
	}
}

export const transcriptMatches = (
	events: ReadonlyArray<JsonSessionEvent>,
	query: string,
): ReadonlyArray<TranscriptMatch> => {
	const search = query.trim()
	if (search === "") {
		return []
	}
	const pattern = new RegExp(search.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`), "iu")
	return events.flatMap((event) => {
		const message = messageText(event)
		const match = message === undefined ? null : pattern.exec(message)
		return match === null ? [] : [{ seq: event.seq, offset: match.index, length: match[0].length }]
	})
}

const matchedText = <M>(
	h: Html.H<M>,
	text: string,
	active: TranscriptMatch | undefined,
): View.Children<M, never> => {
	if (active === undefined) {
		return [text]
	}
	const { offset, length, seq } = active
	return [
		text.slice(0, offset),
		h.mark
			.ref(TranscriptMatchRef.at(String(seq)))
			.attrs(sx(styles.highlight))
			.children(text.slice(offset, offset + length)),
		text.slice(offset + length),
	]
}

function bubble<M>(
	h: Html.H<M>,
	speaker:
		| { readonly type: "person"; readonly name: string | undefined }
		| { readonly type: "agent" },
	content: View.Children<M, never>,
	truncated = false,
	reply?: { readonly id: string; readonly text: string },
) {
	const name = speaker.type === "person" ? speaker.name : undefined
	const label = h.p
		.attrs(sx(ui.eyebrow, name !== undefined && styles.sender))
		.children(name ?? (speaker.type === "person" ? "You" : "Agent"))
	return h.div.attrs(sx(styles.stack, speaker.type === "person" && styles.panel)).children(
		reply === undefined || reply.text.trim() === ""
			? label
			: h.div.attrs(sx(styles.turnFooter)).children(
					label,
					CopyReply(h, {
						key: reply.id,
						props: { value: reply.text, label: truncated ? "Copy partial reply" : "Copy reply" },
						fallback: () => h.span.children(),
					}),
				),
		h.div
			.attrs(sx(styles.body))
			.children(
				content,
				truncated
					? h.span.attrs(sx(styles.description)).children("This reply is incomplete.")
					: null,
			),
	)
}

function entry<M>(
	h: Html.H<M>,
	event: JsonSessionEvent,
	calls: ToolCalls,
	timing: {
		readonly tools: ReadonlyMap<string, number>
		readonly turns: ReadonlyMap<number, number>
	},
	answer: (id: string) => AnswerView<M> | undefined,
	match: TranscriptMatch | undefined,
	toolLocation:
		| {
				readonly sessionId: string
				readonly seq?: number | undefined
				readonly review?: string | undefined
				readonly toolReview?: ToolReview | null
		  }
		| undefined,
	reviewRepositories: M | undefined,
	timedOutTurns: ReadonlySet<number>,
	mcpAccounts: JsonSession["mcp_server_credentials"] | undefined,
): View.Content<M> | null {
	const accountFor = (server: string | undefined) => {
		const bound =
			server === undefined
				? undefined
				: mcpAccounts?.find(({ mcp_server_name }) => mcp_server_name === server)
		return bound?.vault_id === undefined
			? undefined
			: { vault_id: bound.vault_id, credential_id: bound.credential_id }
	}
	switch (event.type) {
		case "system.message":
			return h.p.attrs(sx(ui.controlHint, ui.preserveLines)).children(textOf(event.content, "\n"))
		case "user.message":
			return bubble(h, { type: "person", name: event.actor }, [
				...matchedText(h, textOf(event.content, "\n"), match),
				...event.content
					.filter((part) => part.type === "image")
					.map(({ file_id }, index) => {
						const path = `/v1/files/${encodeURIComponent(file_id)}/content`
						return h.a
							.key(`${index}:${file_id}`)
							.attrs({ href: path, download: "", ...sx(ui.link) })
							.children(`Download image ${index + 1}`)
					}),
			])
		case "agent.message": {
			const text = textOf(event.content)
			return bubble(h, { type: "agent" }, matchedText(h, text, match), event.truncated === true, {
				id: event.id,
				text,
			})
		}
		case "agent.thinking":
			return h.p.attrs(sx(ui.controlHint)).children("Thinking")
		case "user.interrupt":
			return h.p.attrs(sx(ui.controlHint)).children("The turn was interrupted.")
		case "session.error": {
			const { type, message, mcp_server_name: server } = event.error
			return SessionError(h, {
				key: String(event.seq),
				props: {
					type,
					message,
					server: server ?? null,
					account:
						(type === "mcp_authentication_failed_error" ? accountFor(server) : undefined) ?? null,
					reviewRepositories: reviewRepositories !== undefined,
				},
				onEmit: { Review: () => reviewRepositories },
				fallback: () => h.p.attrs(sx(ui.controlHint)).children(message),
			})
		}
		case "session.status_idle": {
			const reason = event.stop_reason.type
			if (reason === "requires_action") {
				return null
			}
			const elapsed = timing.turns.get(event.turn)
			const failed = reason === "retries_exhausted"
			const summary = failed
				? timedOutTurns.has(event.turn)
					? `Turn ${event.turn} timed out`
					: `Turn ${event.turn} failed`
				: `Turn ${event.turn} ended`
			const description =
				event.budget_stop !== undefined &&
				(reason === "budget_reached" || reason === "budget_unavailable")
					? budgetStopDescription(event.budget_stop)
					: reason === "budget_reached"
						? "This turn reached a budget limit. Review Model usage before continuing."
						: reason === "budget_unavailable"
							? "Model spend could not be confirmed. Review Model usage before continuing."
							: reason === "end_turn" || failed
								? null
								: reason.replaceAll("_", " ")
			return h.p.attrs(sx(ui.controlHint, failed && ui.error)).children(
				summary,
				elapsed === undefined
					? null
					: [
							" · ",
							h.time
								.attrs({
									datetime: `PT${elapsed / 1000}S`,
									title: "Total time, including waits for input",
								})
								.children(
									elapsed < 1000
										? `${elapsed} ms`
										: `${(elapsed / 1000).toLocaleString(undefined, { maximumFractionDigits: 1 })} s`,
								),
						],
				description === null ? null : ` · ${description}`,
			)
		}
		case "session.status_queued":
			return h.p
				.attrs(sx(ui.controlHint))
				.children(
					`Waiting for a running session of this workspace to finish. Place in line when sent: ${event.position}.`,
				)
		case "user.message_steered":
			return h.p
				.attrs(sx(ui.controlHint))
				.children(`A waiting message was handed to turn ${event.turn}.`)
		case "user.message_requeued":
			return h.p
				.attrs(sx(ui.controlHint))
				.children(`A message handed to this turn now waits for turn ${event.turn}.`)
		case "session.agent_updated": {
			const left = event.removed_resources.map(({ name }) => name)
			return h.p
				.attrs(sx(ui.controlHint))
				.children(
					`Moved from version ${event.from_version} to version ${event.to_version} of the agent.`,
					left.length === 0 ? null : ` No longer mounted: ${left.join(", ")}.`,
				)
		}
		case "session.status_terminated":
			return h.p.attrs(sx(ui.controlHint)).children("Session terminated.")
		case "agent.tool_use":
		case "agent.mcp_tool_use":
		case "agent.custom_tool_use": {
			const call = calls.calls.get(event.tool_use_id)
			if (call === undefined) {
				return null
			}
			const edit = answer(call.id)
			const account = accountFor(call.server)
			return SessionToolCall(h, {
				key: String(event.seq),
				props: {
					call,
					focus: edit !== undefined && toolLocation?.review === call.id,
					...(edit !== undefined && !edit.disabled && toolLocation?.toolReview?.id === call.id
						? { reviewRequest: toolLocation.toolReview.request }
						: {}),
					...(toolLocation === undefined
						? {}
						: {
								location: {
									id: sessionToolAnchor(event.seq),
									href: sessionPath(toolLocation.sessionId, { tool: event.seq }),
									selected: toolLocation.seq === event.seq,
								},
							}),
					elapsed: timing.tools.get(call.id) ?? null,
					...(account === undefined ? {} : { account }),
					answer:
						edit === undefined
							? null
							: {
									draft: edit.draft,
									fields: edit.fields,
									failed: edit.failed,
									selection: edit.selection,
									disabled: edit.disabled,
									error: edit.error,
								},
				},
				onEmit: {
					Edited: ({ edit: change }) => edit?.edited(change),
					Requested: ({ kind, reply }) => edit?.send(kind, reply),
				},
				fallback: () => h.p.attrs(sx(ui.controlHint)).children(call.name),
			})
		}
		default:
			return null
	}
}

const savedFilesEvent = (events: ReadonlyArray<JsonSessionEvent>, turn: number) => {
	const capture = events.findLastIndex((event) => captureTurnOf(event) === turn)
	for (let index = capture - 1; index >= 0; index--) {
		const event = events[index]
		if (event?.type === "agent.message") {
			return event
		}
		if (
			event?.type === "session.status_running" ||
			event?.type === "session.status_idle" ||
			event?.type === "session.status_terminated"
		) {
			break
		}
	}
	return events[capture]
}

export function SessionTranscript<M>(
	h: Html.H<M>,
	events: ReadonlyArray<JsonSessionEvent>,
	preview: SessionMessagePreview | null,
	calls: ToolCalls,
	answer: (id: string) => AnswerView<M> | undefined,
	savedFiles: { readonly turn: number; readonly open: M } | null,
	match?: TranscriptMatch,
	inspection?: {
		readonly sessionId: string
		readonly selected: number | null
		readonly request?: number | undefined
		readonly locatingRequest: boolean
		readonly focusSelection: boolean
		readonly focusTool?: string | undefined
		readonly toolReview?: ToolReview | null
		readonly tool?: number | undefined
		readonly reviewRepositories?: M | undefined
		readonly mcpAccounts?: JsonSession["mcp_server_credentials"]
		readonly select: (turn: number) => M
		readonly loadEarlier: M
		readonly hasEarlier: boolean
		readonly canLoadEarlier: boolean
		readonly loadingEarlier: boolean
	},
): View.Content<M> {
	const timing = {
		tools: toolElapsedOf(events),
		turns: turnElapsedOf(events, inspection?.hasEarlier ?? false),
	}
	const filesEvent = savedFiles === null ? undefined : savedFilesEvent(events, savedFiles.turn)
	const latest = latestTranscriptMessage(events)
	const latestRequestOrError =
		inspection?.reviewRepositories === undefined
			? undefined
			: events.findLast(({ type }) => type === "user.message" || type === "session.error")
	const lastIdleByTurn = new Map<number, number>()
	const timedOutTurns = new Set<number>()
	let currentTurn: number | undefined
	for (const event of events) {
		if (event.type === "session.status_running") {
			currentTurn = event.turn
		} else if (
			event.type === "session.error" &&
			event.error.type === "model_request_timeout" &&
			currentTurn !== undefined
		) {
			timedOutTurns.add(currentTurn)
		} else if (event.type === "session.status_idle") {
			lastIdleByTurn.set(event.turn, event.seq)
		}
	}
	const rows = events.flatMap((event) => {
		const row = entry(
			h,
			event,
			calls,
			timing,
			answer,
			match?.seq === event.seq ? match : undefined,
			inspection === undefined
				? undefined
				: {
						sessionId: inspection.sessionId,
						seq: inspection.tool,
						review: inspection.focusTool,
						toolReview: inspection.toolReview ?? null,
					},
			event === latestRequestOrError &&
				event.type === "session.error" &&
				event.error.type === "repository_unavailable"
				? inspection?.reviewRepositories
				: undefined,
			timedOutTurns,
			inspection?.mcpAccounts,
		)
		const files =
			savedFiles !== null && event === filesEvent
				? Button(h, { variant: "outline", size: "sm" })
						.on("click", savedFiles.open)
						.children(
							event.type === "agent.message"
								? "View files"
								: `View files from turn ${savedFiles.turn}`,
						)
				: null
		if (
			event.type === "session.status_idle" &&
			row !== null &&
			inspection !== undefined &&
			lastIdleByTurn.get(event.turn) === event.seq
		) {
			const selected = inspection.selected === event.turn
			const turn = `${event.stop_reason.type === "retries_exhausted" ? "failed turn" : "turn"} ${event.turn}`
			return [
				h.li.key(String(event.seq)).children(
					h.div.attrs(sx(styles.turnFooter)).children(
						row,
						Button(h, { variant: "ghost", size: "sm" })
							.attr("aria-expanded", selected ? "true" : "false")
							.attr("aria-controls", selected ? `session-turn-${event.turn}` : undefined)
							.attr("aria-label", `${selected ? "Hide" : "Inspect"} ${turn}`)
							.on("click", inspection.select(event.turn))
							.children(selected ? "Hide" : "Inspect"),
					),
					selected
						? SessionTurnInspector(h, {
								props: {
									sessionId: inspection.sessionId,
									turn: event.turn,
									endSeq: event.seq,
									...(inspection.request === undefined ? {} : { request: inspection.request }),
									locatingRequest: inspection.locatingRequest,
									events,
									hasEarlier: inspection.hasEarlier,
									canLoadEarlier: inspection.canLoadEarlier,
									loadingEarlier: inspection.loadingEarlier,
									focus: inspection.focusSelection,
								},
								onEmit: { Earlier: () => inspection.loadEarlier },
								fallback: (result) => loadingPart(h, result, "turn activity"),
							})
						: null,
					files,
				),
			]
		}
		if (row === null && files === null) {
			return []
		}
		const item = h.li.key(String(event.seq))
		return [
			(event === latest
				? item.ref(LatestTranscriptMessage).attrs({ tabindex: "-1", ...sx(styles.latest) })
				: item
			).children(row, files),
		]
	})
	const draft =
		preview === null
			? ""
			: Object.values(preview.content)
					.map((line) => line?.text ?? "")
					.join("")
	return h.ol
		.attrs({ "aria-label": "Session transcript", ...sx(styles.list) })
		.children(
			rows.length === 0 ? h.li.attrs(sx(ui.hint)).children("No messages yet.") : rows,
			preview === null || draft === ""
				? null
				: h.li.key(preview.id).children(bubble(h, { type: "agent" }, [draft])),
		)
}
