import { accessFailure, RetryRole, ReadRole, mayWrite } from "../effect-ui/WorkspaceRole.ts"
import { isInheritedSessionEnd } from "@checkfu/domain/Session"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TITLE_LENGTH } from "@checkfu/sdk/Limits"
import { Chip, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import {
	Command,
	Component,
	Head,
	Mount,
	Renderer,
	Router,
	Subscription,
	UiSchema,
} from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { newIdempotencyKey } from "../api.ts"
import { CONNECTION_LOST, NO_ANSWER } from "../dashboard-fetch.ts"
import { mergeBySeq, transcriptEvents } from "../event-tail.ts"
import { signInSearch } from "../return-to.ts"
import { sessionOrigin } from "../session-origin.ts"
import {
	readSessionPosition,
	sessionPath,
	sessionRecordedEventsTriggerId,
} from "../session-navigation.ts"
import { captureTurnOf } from "../session-capture.ts"
import { sessionTitle } from "../session-summary.ts"
import { denialLengthError, lengthError, MAX_RESULT_LENGTH } from "../text-limits.ts"
import { sessionCallsOf, unresolvedAnswers } from "../tool-calls.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { retryButton } from "../effect-ui/RetryButton.ts"
import { loadFailure } from "../effect-ui/LoadFailure.ts"
import { AfterSave, holdDraft } from "../effect-ui/DraftGuard.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import {
	imageDraftSizeError,
	imageDraftTooLarge,
	SessionImageDraft,
	sessionMessageBody,
} from "../effect-ui/SessionImages.ts"
import {
	AnswerEdit,
	AnswerKind,
	Submission,
	submission,
	SessionWrite,
	WriteReceipt,
	WriteSession,
} from "../effect-ui/SessionActions.ts"
import {
	followSession,
	historyBlocked,
	LiveEvent,
	Preview,
	ReadOutputs,
	ReadSession,
	ReadSessionEnvironmentName,
	ReadSessionHistory,
	RefreshSession,
	RefreshSessionOutputs,
	RestartSessionHistory,
	SessionActivity,
	SessionKey,
} from "../effect-ui/SessionData.ts"
import {
	LatestTranscriptMessage,
	SessionTranscript,
	TranscriptMatchRef,
	latestTranscriptMessage,
	transcriptMatches,
} from "./SessionTranscript.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const ArchiveConfirmation = Component.lazy("SessionArchiveConfirmation", () =>
	import("../effect-ui/ConfirmAction.ts").then((module) => module.SessionArchiveConfirmation),
)
const SessionResources = Component.lazy("SessionResources", () =>
	import("./SessionResources.ts").then((module) => module.SessionResources),
)
const SessionDiagnostics = Component.lazy("SessionDiagnostics", () =>
	import("./SessionDiagnostics.ts").then((module) => module.SessionDiagnostics),
)
const SessionRename = Component.lazy("SessionRename", () =>
	import("./SessionRename.ts").then((module) => module.SessionRename),
)
const SessionQueue = Component.lazy("SessionQueue", () =>
	import("./SessionQueue.ts").then((module) => module.SessionQueue),
)
const SessionFind = Component.lazy("SessionFind", () =>
	import("./SessionFind.ts").then((module) => module.SessionFind),
)
const SessionOutput = Component.lazy("SessionOutput", () =>
	import("./SessionOutput.ts").then((module) => module.SessionOutput),
)
const SessionImagePicker = Component.lazy("SessionImagePicker", () =>
	import("./SessionImagePicker.ts").then((module) => module.SessionImagePicker),
)
const SignIn = Component.lazy("SignIn", () => import("./SignIn.ts").then((module) => module.SignIn))
const ResourcesPanel = Html.ref("SessionDetail.resources", "section")
const FilesPanel = Html.ref("SessionDetail.files", "section")
const FindTrigger = Html.ref("SessionDetail.findTrigger", "button")
const EventsTrigger = Html.ref(sessionRecordedEventsTriggerId, "button")
const Composer = Html.ref("SessionDetail.composer", "textarea")
const ArchiveTrigger = Html.ref("SessionDetail.archiveTrigger", "button")
const archiveConfirmationId = "session-archive-confirmation"
const RenameTrigger = Html.ref("SessionDetail.renameTrigger", "button")
const renameFormId = "session-rename"

const requestBeforeHistory = (
	events: ReturnType<typeof transcriptEvents>,
	turn: number,
	request: number,
) =>
	(events[0]?.seq ?? Infinity) > request &&
	!events.some((event) => event.type === "session.status_idle" && event.turn < turn)

const loadSessionInspector = () => import("./SessionInspectorSections.ts")
const SessionInspectorSummary = Component.lazy("SessionInspectorSummary", () =>
	loadSessionInspector().then((module) => module.SessionInspectorSummary),
)
const SessionUsage = Component.lazy("SessionUsage", () =>
	loadSessionInspector().then((module) => module.SessionUsage),
)
const SessionAutomation = Component.lazy("SessionAutomation", () =>
	loadSessionInspector().then((module) => module.SessionAutomation),
)

const desktop = "@media (min-width: 62rem)"
const wideEvents = "@media (min-width: 86rem)"
const singleColumn = "minmax(0, 1fr)"
const conversationColumns = "minmax(0, 1.9fr) minmax(16rem, 1fr)"
/**
 * Keeps the row a person reads where it is on the screen when the button in this element adds
 * earlier rows to the list that follows it.
 *
 * The browser holds the focused button in place instead, and holds nothing at the top of a page.
 */
const KeepReadingPlace = Mount.make("dashboard/KeepReadingPlace", {}, (element: HTMLElement) =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const view = element.ownerDocument.defaultView
			const listeners = new AbortController()
			let read: { readonly row: Element; readonly first: Element | null } | null = null
			let top = 0
			const measure = () => {
				top = read?.row.getBoundingClientRect().top ?? 0
			}
			const observer = new MutationObserver(() => {
				if (read === null || element.nextElementSibling?.firstElementChild === read.first) {
					return
				}
				const { row } = read
				read = null
				observer.disconnect()
				if (row.isConnected) {
					view?.scrollBy({ top: row.getBoundingClientRect().top - top, behavior: "instant" })
				}
			})
			element.addEventListener(
				"click",
				() => {
					const list = element.nextElementSibling
					const row = [...(list?.children ?? [])].find(
						(child) => child.getBoundingClientRect().bottom > 0,
					)
					observer.disconnect()
					if (list !== null && row !== undefined) {
						read = { row, first: list.firstElementChild }
						measure()
						observer.observe(list, { childList: true })
					}
				},
				{ signal: listeners.signal },
			)
			view?.addEventListener("scroll", measure, { passive: true, signal: listeners.signal })
			return () => {
				observer.disconnect()
				listeners.abort()
			}
		}),
		() => Stream.runDrain(Stream.never),
		(stop) => Effect.sync(stop),
	).pipe(Effect.as(Component.noop)),
)

const measureComposer = (form: HTMLElement) => {
	form.parentElement?.style.setProperty("--reply-height", `${form.offsetHeight}px`)
}

const JumpToLatest = Command.make(
	"dashboard/JumpToLatest",
	{},
	Effect.fnUntraced(function* () {
		const refs = yield* Renderer.Refs
		const latest = yield* refs.lookup(LatestTranscriptMessage)
		if (Option.isNone(latest)) {
			return
		}
		// A jump can reach the host before ResizeObserver reports a growing draft.
		const form = Option.getOrUndefined(yield* refs.lookup(Composer))?.form ?? null
		if (form !== null) {
			measureComposer(form)
		}
		const host = yield* Html.Host
		host.scrollIntoView(latest.value, { block: "end" })
		host.focus(latest.value, { preventScroll: true })
	}),
)

const MeasureComposer = Mount.make("dashboard/MeasureComposer", {}, (element: HTMLElement) =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const conversation = element.parentElement
			const observer = new ResizeObserver(() => measureComposer(element))
			observer.observe(element, { box: "border-box" })
			return () => {
				observer.disconnect()
				conversation?.style.removeProperty("--reply-height")
			}
		}),
		() => Stream.runDrain(Stream.never),
		(stop) => Effect.sync(stop),
	).pipe(Effect.as(Component.noop)),
)

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", rowGap: space.lg },
	sessionHeader: {
		display: "grid",
		gap: space.md,
		borderBottom: `1px solid ${color.border}`,
		paddingBottom: space.lg,
	},
	sessionTitle: {
		fontSize: "clamp(1.5rem, 3vw, 2rem)",
		lineHeight: 1.18,
		letterSpacing: "-0.035em",
	},
	sessionActions: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		columnGap: space.control,
		rowGap: space.xs,
	},
	workspaceAction: { fontSize: font.control, fontWeight: 500, paddingBlock: space.sm },
	lifecycleActions: { display: "flex", alignItems: "center", gap: space.xs },
	layout: {
		display: "grid",
		alignItems: "start",
		gap: space.xxl,
		gridTemplateColumns: {
			default: singleColumn,
			[desktop]: conversationColumns,
		},
	},
	eventLayout: {
		gridTemplateColumns: {
			default: singleColumn,
			[desktop]: conversationColumns,
			[wideEvents]: "minmax(0, 1.15fr) minmax(0, 1fr)",
		},
	},
	panel: { minWidth: 0 },
	eventPanel: { minWidth: 0, order: { default: 0, [wideEvents]: 1 } },
	eventConversation: { display: { default: "none", [wideEvents]: "flex" } },
	eventSettings: { display: { default: "flex", [wideEvents]: "none" } },
	inspector: {
		minWidth: 0,
		overflowWrap: "anywhere",
		display: "flex",
		flexDirection: "column",
		gap: space.lg,
		padding: space.lg,
		borderRadius: radius.lg,
		border: `1px solid ${color.border}`,
		backgroundColor: `color-mix(in oklab, ${color.muted} 35%, ${color.background})`,
	},
	conversationHeader: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
	},
	composer: {
		position: "sticky",
		bottom: 0,
		display: "flex",
		flexDirection: "column",
		rowGap: space.xs,
		backgroundColor: color.background,
		borderRadius: "0.875rem",
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: { default: color.border, ":focus-within": color.focus },
		boxShadow: "0 -1px 10px rgb(0 0 0 / 0.03)",
		padding: space.md,
	},
	composerInput: {
		borderWidth: 0,
		backgroundColor: "transparent",
		outlineOffset: "-2px",
		maxHeight: "12rem",
		overflowY: "auto",
		resize: "none",
	},
	composerError: { paddingInline: space.control },
	composerActions: { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: space.md },
	attachAction: { marginInlineEnd: "auto" },
})

const Answer = Schema.Struct({
	fields: Schema.Record(Schema.String, Schema.String),
	draft: Schema.String,
	failed: Schema.Boolean,
	selection: Schema.Array(Schema.String),
	state: Schema.Literals(["editing", "pending", "locked"]),
	error: Schema.NullOr(Schema.String),
	submission: Schema.NullOr(Submission),
})
type Answer = typeof Answer.Type
const emptyAnswer: Answer = {
	fields: {},
	draft: "",
	failed: false,
	selection: [],
	state: "editing",
	error: null,
	submission: null,
}
const answerOf = (answers: Readonly<Record<string, Answer>>, id: string) =>
	Object.hasOwn(answers, id) ? (answers[id] ?? emptyAnswer) : emptyAnswer
const hasAnswerDraft = (answer: Answer) =>
	answer.state !== "locked" &&
	(answer.draft !== "" ||
		Object.values(answer.fields).some((value) => value !== "") ||
		answer.failed ||
		answer.selection.length > 0 ||
		answer.submission !== null)
const draftedAnswer = (answers: Readonly<Record<string, Answer>>) =>
	Object.entries(answers).find(([, answer]) => hasAnswerDraft(answer))?.[0]

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	ToggleDetails: { mode: Schema.optionalKey(Schema.Literals(["true", "events"])) },
	SessionObserved: {},
	HistoryObserved: {},
	Authenticated: {},
	Live: { activity: SessionActivity },
	RetryAccess: {},
	RetrySession: {},
	RetryHistory: {},
	LoadEarlier: {},
	ActedOnWaitingMessage: {},
	InspectTurn: { turn: Schema.Int },
	ShowFiles: {},
	ReviewRepositories: {},
	ToggleResources: { open: Schema.Boolean },
	JumpToLatest: {},
	ReviewTool: { id: Schema.String },
	ToggleFind: {},
	ToggleSearchEarlier: {},
	SearchTranscript: { text: Schema.String },
	MoveTranscriptMatch: { step: Schema.Literals([-1, 1]) },
	SetDraft: { text: Schema.String },
	DiscardReply: {},
	ShowImages: {},
	ImagesChanged: { images: Schema.Array(SessionImageDraft), reading: Schema.Boolean },
	Send: { candidate: Schema.String },
	Interrupt: { candidate: Schema.String },
	OpenRename: {},
	EditTitle: { title: Schema.String },
	CancelRename: {},
	SaveTitle: {},
	ReviewArchive: {},
	CancelArchive: {},
	ConfirmArchive: {},
	EditAnswer: { id: Schema.String, edit: AnswerEdit },
	Answer: {
		id: Schema.String,
		kind: AnswerKind,
		candidate: Schema.String,
		reply: Schema.optionalKey(Schema.String),
	},
	Written: { receipt: WriteReceipt },
})
type Message = typeof Message.Type
const to = (href: string) => Message.Navigate({ href })
const matchIndex = (matches: ReturnType<typeof transcriptMatches>, selected: number | null) =>
	Math.max(
		0,
		matches.findIndex(({ seq }) => seq === selected),
	)
const scrollToMatch = (seq: number) =>
	HtmlCommand.scrollIntoView(TranscriptMatchRef.at(String(seq)), () => Component.noop, {
		block: "center",
	})

const Model = Schema.Struct({
	tail: Schema.Array(LiveEvent),
	preview: Schema.NullOr(Preview),
	reconnecting: Schema.Boolean,
	recovery: Schema.Int,
	finding: Schema.Boolean,
	searchingEarlier: Schema.Boolean,
	search: Schema.String,
	selectedMatch: Schema.NullOr(Schema.Int),
	resourcesOpen: Schema.Boolean,
	inspectedTurn: Schema.optionalKey(Schema.NullOr(Schema.Int)),
	draft: Schema.String,
	images: Schema.Array(SessionImageDraft),
	readingImages: Schema.Boolean,
	showImages: Schema.Boolean,
	signInRequired: Schema.Boolean,
	restoredAnswer: Schema.NullOr(Schema.String),
	toolReview: Schema.NullOr(Schema.Struct({ id: Schema.String, request: Schema.Int })),
	sending: Schema.Boolean,
	interrupting: Schema.Boolean,
	archive: Schema.Literals(["idle", "review", "pending"]),
	rename: Schema.NullOr(
		Schema.Struct({
			title: Schema.String,
			pending: Schema.Boolean,
			error: Schema.NullOr(Schema.String),
		}),
	),
	sendKey: Schema.NullOr(Submission),
	interruptKey: Schema.NullOr(Submission),
	answers: Schema.Record(Schema.String, Answer),
	sendError: Schema.NullOr(Schema.String),
	interruptError: Schema.NullOr(Schema.String),
	archiveError: Schema.NullOr(Schema.String),
})

const draftKey = "session-reply"

const endIn = (sessionId: string, events: (typeof Model.Type)["tail"]) => {
	let terminated = false
	for (const { type, id } of events) {
		if (type !== "session.status_terminated" && type !== "session.archived") {
			continue
		}
		if (isInheritedSessionEnd(sessionId, type, id)) {
			continue
		}
		if (type === "session.archived") {
			return "archived"
		}
		terminated = true
	}
	return terminated ? "terminated" : undefined
}

const sessionActivity = (
	session:
		| { readonly turn: number; readonly status: string; readonly requires_action?: boolean }
		| undefined,
	{ fold, waiting }: ReturnType<typeof sessionCallsOf>,
) => {
	const current =
		session !== undefined &&
		session.turn >= fold.turn.turn &&
		(session.turn === 0 || session.turn > fold.settled.turn)
	if (waiting.size > 0 || (current && session.requires_action === true)) {
		return "waiting"
	}
	if (current ? session.status === "running" : fold.turn.status === "running") {
		return "running"
	}
	return "idle"
}

const sessionEnd = (
	sessionId: string,
	session: { readonly archived_at: string | null; readonly status: string } | undefined,
	history: (typeof Model.Type)["tail"] | undefined,
	tail: (typeof Model.Type)["tail"],
) => {
	const stored = endIn(sessionId, history ?? [])
	const live = endIn(sessionId, tail)
	const archived =
		(session !== undefined && session.archived_at !== null) ||
		stored === "archived" ||
		live === "archived"
	const terminated =
		session?.status === "terminated" || stored === "terminated" || live === "terminated"
	return {
		end: archived ? "archived" : terminated ? "terminated" : undefined,
		storedArchive: stored === "archived",
	} as const
}

const closeDialogs = { archive: "idle", archiveError: null, rename: null } as const

const hasReply = (model: typeof Model.Type) =>
	model.draft.trim() !== "" ||
	model.images.length > 0 ||
	model.readingImages ||
	draftedAnswer(model.answers) !== undefined

const unlessLost = (error: string | null) =>
	error === CONNECTION_LOST || error === NO_ANSWER ? null : error

export const SessionDetail = Html.component({
	name: "SessionDetail",
	props: Schema.Struct({
		...SessionKey,
		details: Schema.optionalKey(Schema.String),
		from: Schema.optionalKey(Schema.String),
		request: Schema.optionalKey(Schema.String),
		review: Schema.optionalKey(Schema.String),
		tool: Schema.optionalKey(Schema.String),
		turn: Schema.optionalKey(Schema.String),
	}),
	model: Model,
	message: Message,
	restore: false,
	queries: {
		role: { query: ReadRole, args: () => ({ visit: 0 }), restore: false },
		session: {
			query: ReadSession,
			args: ({ props: { sessionId } }) => ({ sessionId }),
			restore: false,
			onChange: () => Message.SessionObserved(),
		},
		environment: {
			query: ReadSessionEnvironmentName,
			args: ({ queries }) => {
				const session = valueOf(queries.session)
				return session === undefined ? undefined : { environmentId: session.environment_id }
			},
			dropPrevious: true,
		},
		output: {
			query: ReadOutputs,
			args: ({ props: { sessionId } }) => ({ sessionId }),
			restore: false,
		},
		history: {
			query: ReadSessionHistory,
			args: ({ props: { sessionId } }) => ({ sessionId }),
			restore: false,
			onChange: () => Message.HistoryObserved(),
		},
	},
})
	.make({
		head: ({ model, queries }) => {
			if (model.signInRequired || errorOf(queries.session)?.signedOut === true) {
				return [Head.title("Sign in · Checkfu")]
			}
			const session = valueOf(queries.session)
			if (session === undefined) {
				return []
			}
			const title = `${sessionTitle(session) ?? "Untitled session"} · Checkfu`
			const items = valueOf(queries.history)?.items
			const { end } = sessionEnd(session.id, session, items, model.tail)
			const activity = sessionActivity(
				session,
				sessionCallsOf(transcriptEvents(items?.toReversed() ?? [], model.tail)),
			)
			return [
				Head.title(
					activity === "waiting" && end === undefined ? `Waiting on you: ${title}` : title,
				),
			]
		},
		init: () => ({
			tail: [],
			preview: null,
			reconnecting: false,
			recovery: 0,
			finding: false,
			searchingEarlier: false,
			search: "",
			selectedMatch: null,
			resourcesOpen: false,
			draft: "",
			images: [],
			readingImages: false,
			showImages: false,
			signInRequired: false,
			restoredAnswer: null,
			toolReview: null,
			sending: false,
			interrupting: false,
			archive: "idle" as const,
			rename: null,
			sendKey: null,
			interruptKey: null,
			answers: {},
			sendError: null,
			interruptError: null,
			archiveError: null,
		}),
		subscriptions: ({ props: { sessionId }, queries, model }) => {
			const session = valueOf(queries.session)
			const history = valueOf(queries.history)
			const { storedArchive } = sessionEnd(sessionId, session, history?.items, model.tail)
			return [
				hasReply(model) && holdDraft(draftKey, { resource: "session", saving: model.sending }),
				!model.signInRequired &&
					history !== undefined &&
					// Live endings schedule one last refresh, which unsubscribing would cancel.
					!storedArchive &&
					Subscription.make("session-activity", sessionId, () =>
						followSession(sessionId, history.items[0]?.seq ?? 0).pipe(
							Stream.map((activity) => Message.Live({ activity })),
						),
					),
			]
		},
		update: ($, input) => {
			const message = input._tag === "Live" ? input.activity : input
			if (message._tag === "Preview") {
				return $.evolve({ preview: message.preview })
			}
			if (message._tag === "SetDraft") {
				return $.evolve({ draft: message.text })
			}
			const {
				model,
				props: {
					sessionId,
					details,
					from,
					review,
					turn: turnSearch,
					request: requestSearch,
					tool: toolSearch,
				},
			} = $
			const turn = readSessionPosition(turnSearch)
			const request = readSessionPosition(requestSearch)
			const tool = readSessionPosition(toolSearch)
			const session = valueOf($.queries.session)
			const history = valueOf($.queries.history)
			const stored = history?.items.toReversed() ?? []
			const events = transcriptEvents(stored, model.tail)
			const calls = sessionCallsOf(events)
			const { fold, waiting, unseen } = calls
			const activity = sessionActivity(session, calls)
			const { end } = sessionEnd(sessionId, session, stored, model.tail)
			const writable = mayWrite($.queries.role)
			const canReply = writable && session !== undefined && end === undefined
			const canManage = writable && session !== undefined && end !== "archived"
			const refresh = RefreshSession.make({ sessionId })
			const write = (action: SessionWrite) =>
				Command.map(WriteSession.make({ sessionId, action }), (receipt) =>
					Message.Written({ receipt }),
				)
			const origin = sessionOrigin(from)?.href
			const path = sessionPath(sessionId, { details, from: origin, request, review, tool, turn })
			const redirect = Navigate.make({
				href: hrefWith("/sign-in", signInSearch(path)),
				replace: true,
			})
			const hasDraft = () => (canManage && model.rename !== null) || hasReply(model)
			const requestSignIn = () =>
				model.signInRequired
					? model
					: hasDraft()
						? $.evolve({ signInRequired: true, searchingEarlier: false })
						: $.run(redirect)
			const observed = () =>
				end === "archived" && (model.archive !== "idle" || model.rename !== null)
					? $.evolve(closeDialogs)
					: $
			const selectMatch = (search: string, selectedMatch: number | null) => {
				const next = $.evolve({
					search,
					selectedMatch,
					searchingEarlier: model.searchingEarlier && search.trim() !== "",
				})
				return selectedMatch === null ? next : next.run(scrollToMatch(selectedMatch))
			}
			const firstUnselected = (loaded: typeof events) =>
				model.selectedMatch === null ? transcriptMatches(loaded, model.search)[0] : undefined
			const seekEarlierTurn =
				turn !== undefined &&
				session !== undefined &&
				turn <= session.turn &&
				model.inspectedTurn === undefined &&
				(!events.some((event) => event.type === "session.status_idle" && event.turn <= turn) ||
					(request !== undefined && requestBeforeHistory(events, turn, request)))
			const seekEarlierTool = tool !== undefined && (stored[0]?.seq ?? 0) > tool
			const seekEarlier = seekEarlierTurn || seekEarlierTool || (canReply && unseen.length > 0)
			const showingEvents = details === "events"
			const setDetails = (mode?: "true" | "events") =>
				Router.patchSearch(
					DashboardRoute,
					{ _tag: "SessionDetail", params: { sessionId }, search: {} },
					{ details: mode },
				).pipe(Command.asNoop)
			switch (message._tag) {
				case "DiscardReply":
					return canReply || model.sending
						? model
						: $.evolve({ draft: "", images: [], answers: {}, readingImages: false, sendKey: null })
				case "Navigate":
					return $.run(Navigate.make({ href: message.href }))
				case "ToggleDetails": {
					const next = $.evolve({ toolReview: null }).run(setDetails(message.mode))
					return showingEvents && message.mode === undefined
						? next.run(HtmlCommand.focus(EventsTrigger, () => Component.noop))
						: next
				}
				case "SessionObserved":
					if (model.signInRequired) {
						return model
					}
					if (!$.queries.session.waiting && errorOf($.queries.session)?.signedOut === true) {
						return requestSignIn()
					}
					return seekEarlier && history?.more._tag === "Available"
						? observed().loadMore("history")
						: observed().model
				case "HistoryObserved": {
					if (model.signInRequired) {
						return model
					}
					if (
						!$.queries.history.waiting &&
						(errorOf($.queries.history)?.signedOut === true ||
							(history?.more._tag === "Failed" && history.more.error.signedOut))
					) {
						return requestSignIn()
					}
					const current = observed().evolve({
						answers: end === undefined ? unresolvedAnswers(model.answers, fold) : model.answers,
					})
					const more = history?.more._tag
					if (model.searchingEarlier && more !== "Loading") {
						const searchingEarlier = more === "Available"
						const first = firstUnselected(events)
						const next = current.evolve({
							searchingEarlier,
							selectedMatch: first?.seq ?? model.selectedMatch,
						})
						const selected = first === undefined ? next : next.run(scrollToMatch(first.seq))
						return searchingEarlier ? selected.loadMore("history") : selected
					}
					if (seekEarlier && more === "Available") {
						return current.loadMore("history")
					}
					const first = firstUnselected(events)
					return first === undefined
						? current.model
						: current.evolve({ selectedMatch: first.seq }).run(scrollToMatch(first.seq))
				}
				case "Authenticated": {
					const restoredAnswer = draftedAnswer(model.answers) ?? null
					return $.evolve({
						signInRequired: false,
						restoredAnswer,
						toolReview: null,
						readingImages: false,
						sendError: model.readingImages
							? "Choose the interrupted image selection again."
							: model.sendError,
					}).run(
						...(model.rename === null && restoredAnswer === null
							? [HtmlCommand.focus(Composer, () => Component.noop)]
							: []),
						refresh,
						RestartSessionHistory.make({ sessionId }),
						RefreshSessionOutputs.make(),
					)
				}
				case "Events": {
					const incoming = message.events
					const tail = mergeBySeq(model.tail, incoming)
					const loaded = transcriptEvents(stored, tail)
					const calls = sessionCallsOf(loaded)
					const first = firstUnselected(loaded)
					const incomingEnd = endIn(sessionId, incoming)
					const updated = $.evolve({
						answers:
							end === undefined && incomingEnd === undefined
								? unresolvedAnswers(model.answers, calls.fold)
								: model.answers,
						tail,
						...(incomingEnd === "archived" ? closeDialogs : {}),
						selectedMatch: first?.seq ?? model.selectedMatch,
					})
					const next = first === undefined ? updated : updated.run(scrollToMatch(first.seq))
					return canReply &&
						incomingEnd === undefined &&
						history?.more._tag === "Available" &&
						calls.unseen.length > 0
						? next.loadMore("history")
						: next
				}
				case "Connection":
					return $.evolve({ reconnecting: message.reconnecting })
				case "SnapshotChanged":
					return $.run(refresh)
				case "Captured":
				case "Recovered":
					return $.evolve({
						recovery: model.recovery + 1,
						sendError: unlessLost(model.sendError),
						interruptError: unlessLost(model.interruptError),
						archiveError: unlessLost(model.archiveError),
					}).run(RefreshSessionOutputs.make())
				case "SignedOut":
					return requestSignIn()
				case "RetryAccess":
					return $.run(RetryRole.make({ visit: 0 }))
				case "RetrySession":
					return $.run(refresh)
				case "RetryHistory":
					return history?.more._tag === "Failed"
						? $.loadMore("history")
						: $.run(refresh, RestartSessionHistory.make({ sessionId }))
				case "LoadEarlier":
					return $.loadMore("history")
				case "ActedOnWaitingMessage":
					return $.run(HtmlCommand.focus(Composer, () => Component.noop))
				case "InspectTurn": {
					const inspected = model.inspectedTurn === undefined ? turn : model.inspectedTurn
					const closing = inspected === message.turn
					const next = $.evolve({ inspectedTurn: closing ? null : message.turn })
					return closing && model.selectedMatch !== null
						? next.run(scrollToMatch(model.selectedMatch))
						: next
				}
				case "ReviewRepositories":
					return $.evolve({ resourcesOpen: true }).run(
						HtmlCommand.focus(ResourcesPanel, () => Component.noop),
					)
				case "ToggleResources":
					return $.evolve({ resourcesOpen: message.open })
				case "ShowFiles":
					return $.run(HtmlCommand.focus(FilesPanel, () => Component.noop))
				case "JumpToLatest":
					return $.run(JumpToLatest.make().pipe(Command.asNoop))
				case "ReviewTool": {
					if (
						!canReply ||
						!waiting.has(message.id) ||
						!fold.calls.has(message.id) ||
						answerOf(model.answers, message.id).state !== "editing"
					) {
						return model
					}
					const next = $.evolve({
						toolReview: { id: message.id, request: (model.toolReview?.request ?? 0) + 1 },
					})
					return showingEvents ? next.run(setDetails()) : next
				}
				case "ToggleFind": {
					const next = $.evolve({
						finding: !model.finding,
						searchingEarlier: false,
						search: "",
						selectedMatch: null,
					})
					return model.finding
						? next.run(HtmlCommand.focus(FindTrigger, () => Component.noop))
						: next
				}
				case "ToggleSearchEarlier": {
					if (model.searchingEarlier) {
						return $.evolve({ searchingEarlier: false })
					}
					const more = history?.more._tag
					const next = $.evolve({ searchingEarlier: true })
					return more === "Available" || more === "Failed"
						? next.loadMore("history")
						: more === "Loading"
							? next
							: model
				}
				case "SearchTranscript":
					return selectMatch(message.text, transcriptMatches(events, message.text)[0]?.seq ?? null)
				case "MoveTranscriptMatch": {
					const matches = transcriptMatches(events, model.search)
					const index = matchIndex(matches, model.selectedMatch)
					const selected = matches[(index + message.step + matches.length) % matches.length]
					return selected === undefined ? model : selectMatch(model.search, selected.seq)
				}
				case "ShowImages":
					return $.evolve({ showImages: true })
				case "ImagesChanged":
					return $.evolve({ images: message.images, readingImages: message.reading })
				case "Send": {
					if (
						model.signInRequired ||
						!canReply ||
						history === undefined ||
						model.sending ||
						model.readingImages ||
						activity === "waiting" ||
						(model.draft.trim() === "" && model.images.length === 0) ||
						imageDraftTooLarge(model.draft, model.images) ||
						model.draft.length > MAX_MESSAGE_TEXT_LENGTH
					) {
						return model
					}
					const text = model.draft.trim() === "" ? "" : model.draft
					const images = model.images
					const sendKey = submission(
						model.sendKey,
						JSON.stringify(sessionMessageBody(text, images)),
						message.candidate,
					)
					return $.evolve({ sendKey, sending: true, sendError: null }).run(
						write(SessionWrite.Send({ text, images, key: sendKey.key })),
						// The Send button is disabled while it sends, and would drop the focus.
						HtmlCommand.focus(Composer, () => Component.noop),
					)
				}
				case "Interrupt": {
					if (!canReply || model.interrupting || activity === "idle") {
						return model
					}
					const interruptKey = submission(
						model.interruptKey,
						String(session?.turn),
						message.candidate,
					)
					return $.evolve({ interruptKey, interrupting: true, interruptError: null }).run(
						write(SessionWrite.Interrupt({ key: interruptKey.key })),
					)
				}
				case "OpenRename":
					return !canManage || model.archive !== "idle" || model.rename !== null
						? model
						: $.evolve({
								rename: { title: sessionTitle(session) ?? "", pending: false, error: null },
							})
				case "EditTitle":
					return model.rename === null || model.rename.pending
						? model
						: $.evolve({ rename: { title: message.title, pending: false, error: null } })
				case "CancelRename":
					return model.rename === null || model.rename.pending
						? model
						: $.evolve({ rename: null }).run(HtmlCommand.focus(RenameTrigger, () => Component.noop))
				case "SaveTitle": {
					const title = model.rename?.title.trim() ?? ""
					return !canManage ||
						model.rename === null ||
						model.rename.pending ||
						title === (sessionTitle(session) ?? "") ||
						lengthError(title, MAX_TITLE_LENGTH) !== undefined
						? model
						: $.evolve({ rename: { ...model.rename, pending: true, error: null } }).run(
								write(SessionWrite.Rename({ title: title === "" ? null : title })),
							)
				}
				case "ReviewArchive":
					return !canManage || model.archive !== "idle" || model.rename !== null
						? model
						: $.evolve({ archive: "review", archiveError: null })
				case "CancelArchive":
					return model.archive === "review"
						? $.evolve({ archive: "idle" }).run(
								HtmlCommand.focus(ArchiveTrigger, () => Component.noop),
							)
						: model
				case "ConfirmArchive":
					return !canManage || model.archive !== "review"
						? model
						: $.evolve({ archive: "pending" }).run(write(SessionWrite.Archive()))
				case "EditAnswer": {
					const answer = answerOf(model.answers, message.id)
					return !canReply || !waiting.has(message.id) || answer.state !== "editing"
						? model
						: $.evolve({
								answers: {
									...model.answers,
									[message.id]: {
										...answer,
										...message.edit,
										fields: { ...answer.fields, ...message.edit.fields },
									},
								},
							})
				}
				case "Answer": {
					const { id, kind } = message
					const answer = answerOf(model.answers, id)
					const value = message.reply ?? answer.draft
					if (
						model.signInRequired ||
						!canReply ||
						!waiting.has(id) ||
						answer.state !== "editing" ||
						(kind === "answer" &&
							(answer.draft.length > MAX_RESULT_LENGTH ||
								(answer.selection.length === 0 && answer.draft.trim() === ""))) ||
						(kind === "result" && value.length > MAX_RESULT_LENGTH) ||
						(kind === "deny" && denialLengthError(answer.draft) !== undefined)
					) {
						return model
					}
					const intent = submission(
						answer.submission,
						JSON.stringify(
							kind === "allow" ? kind : [kind, value, answer.failed, answer.selection],
						),
						message.candidate,
					)
					return $.evolve({
						toolReview: model.toolReview?.id === id ? null : model.toolReview,
						answers: {
							...model.answers,
							[id]: { ...answer, state: "pending", error: null, submission: intent },
						},
					}).run(
						write(
							SessionWrite.Answer({
								id,
								kind,
								value,
								failed: answer.failed,
								selection: answer.selection,
								key: intent.key,
							}),
						),
					)
				}
				case "Written": {
					const { action, outcome } = message.receipt
					const refused = outcome._tag === "Refused"
					const signedOut = refused && outcome.signedOut
					if (
						signedOut &&
						!model.signInRequired &&
						action._tag !== "Send" &&
						action._tag !== "Answer" &&
						!hasDraft()
					) {
						return $.run(redirect)
					}
					const error = refused && !signedOut ? outcome.error : null
					const signInRequired = model.signInRequired || signedOut
					switch (action._tag) {
						case "Send": {
							const sent = $.evolve({
								signInRequired,
								sending: false,
								sendError: error,
								sendKey: refused ? model.sendKey : null,
								draft:
									!refused && (action.text === model.draft || model.draft.trim() === "")
										? ""
										: model.draft,
								images: refused ? model.images : [],
								showImages: refused && model.showImages,
							})
							// Text written after this one was sent still holds the page.
							return refused || hasReply(sent.model)
								? sent
								: sent.run(AfterSave.make({ key: draftKey }))
						}
						case "Interrupt":
							return $.evolve({
								signInRequired,
								interrupting: false,
								interruptError: error,
								interruptKey: refused ? model.interruptKey : null,
							})
						case "Rename":
							if (model.rename === null) {
								return model
							}
							return refused
								? $.evolve({
										signInRequired,
										rename: { ...model.rename, pending: false, error },
									})
								: $.evolve({ rename: null }).run(focusWhenLost(RenameTrigger))
						case "Archive":
							return $.evolve({
								signInRequired,
								archive: "idle",
								archiveError: error,
							})
						case "Answer": {
							const current = answerOf(model.answers, action.id)
							if (current.submission?.key !== action.key) {
								return model
							}
							const locked =
								outcome._tag === "Saved" || (outcome._tag === "Refused" && outcome.settled)
							return $.evolve({
								signInRequired,
								answers: {
									...model.answers,
									[action.id]: { ...current, state: locked ? "locked" : "editing", error },
								},
							})
						}
					}
				}
			}
		},
		view: (h, model) => {
			if (model.signInRequired) {
				return h.div.children(
					SignIn(h, {
						props: {
							embedded: true,
							description:
								draftedAnswer(model.answers) === undefined
									? "Your draft is still here. After signing in, select Send to continue."
									: "Your tool response is still here. Review it and submit it after signing in.",
						},
						onEmit: { Authenticated: () => Message.Authenticated() },
						fallback: (result) => loadingPart(h, result, "sign-in"),
					}),
				)
			}
			const session = valueOf(h.queries.session)
			const problem = errorOf(h.queries.session)
			const origin = sessionOrigin(h.props.from ?? "/sessions", session?.id) ?? {
				href: "/sessions",
				label: "Sessions",
			}
			if (session === undefined) {
				return problem === undefined
					? h.p.attr("role", "status").children("Loading session…")
					: loadFailure(h, {
							resource: "Session",
							error: problem,
							list: { ...origin, open: to(origin.href) },
							retry: Message.RetrySession(),
						})
			}
			const history = valueOf(h.queries.history)
			const events = transcriptEvents(history?.items.toReversed() ?? [], model.tail)
			const calls = sessionCallsOf(events)
			const { fold, waiting, unseen } = calls
			const activity = sessionActivity(session, calls)
			const { end } = sessionEnd(session.id, session, history?.items, model.tail)
			const writable = mayWrite(h.queries.role)
			const open = end === undefined
			const canReply = open && writable
			const archived = end === "archived"
			const rename = !writable || archived ? null : model.rename
			const title = sessionTitle(session) ?? ""
			const reviewingArchive = model.archive === "review" || model.archive === "pending"

			// A queued message may be older than the loaded history.
			const unprocessed = events.flatMap((event) =>
				event.type === "user.message" && event.processed_at === null ? [event] : [],
			)
			const historyError = errorOf(h.queries.history)
			const more = history?.more
			const olderError = more?._tag === "Failed" ? more.error.message : null
			const blocked = history !== undefined && historyBlocked(history.pages)
			const hasEarlier = more !== undefined && more._tag !== "End"
			const review = h.props.review
			const tool = readSessionPosition(h.props.tool)
			const locatingTool =
				tool !== undefined &&
				(events[0]?.seq ?? 0) > tool &&
				!blocked &&
				(more?._tag === "Loading" || more?._tag === "Available")
			const missingTool =
				tool !== undefined &&
				!locatingTool &&
				!blocked &&
				olderError === null &&
				!events.some(
					(event) =>
						event.seq === tool &&
						(event.type === "agent.tool_use" ||
							event.type === "agent.mcp_tool_use" ||
							event.type === "agent.custom_tool_use"),
				)
			const turn = readSessionPosition(h.props.turn)
			const request =
				model.inspectedTurn === undefined ? readSessionPosition(h.props.request) : undefined
			const locatingRequest =
				turn !== undefined &&
				request !== undefined &&
				!blocked &&
				(more?._tag === "Loading" || more?._tag === "Available") &&
				requestBeforeHistory(events, turn, request)
			const missingTurn =
				turn !== undefined &&
				!events.some((event) => event.type === "session.status_idle" && event.turn === turn)
			const locatingTurn =
				missingTurn &&
				turn <= session.turn &&
				!events.some((event) => event.type === "session.status_idle" && event.turn < turn) &&
				(more?._tag === "Loading" || more?._tag === "Available")
			const details = h.props.details === "true"
			const showingEvents = h.props.details === "events"
			const conversationStyle = sx(
				styles.stack,
				styles.panel,
				showingEvents && styles.eventConversation,
			)
			const diagnostics = () =>
				SessionDiagnostics(h, {
					key: session.id,
					props: {
						session: open ? session : { ...session, status: "terminated" },
						returnHref: origin.href,
						writable,
						canChange: canReply && activity === "idle" && !model.sending,
						eventView: showingEvents,
					},
					fallback: (result) => loadingPart(h, result, "session details"),
				})
			const environmentName = valueOf(h.queries.environment)
			const scheduleHref = hrefWith("/automations/new", { from_session: session.id })
			const reuseHref = hrefWith("/sessions/new", { from_session: session.id })
			const statuses = {
				archived: ["Archived", "gray"],
				waiting: ["Waiting on you", "yellow"],
				running: ["Running", "blue"],
				idle: ["Idle", "green"],
				unsettled: ["Idle, not settled", "blue"],
				terminated: ["Terminated", "red"],
			} as const
			const [label, tone] =
				statuses[end ?? (activity === "idle" && session.settled === false ? "unsettled" : activity)]
			const captured = events.findLast((event) => captureTurnOf(event) !== undefined)
			const outputTurn = captured === undefined ? 0 : (captureTurnOf(captured) ?? 0)
			const outputs = h.queries.output
			const output = valueOf(outputs)
			const outputProblem = errorOf(outputs)
			const savedFiles =
				output?.status === "saved" && output.files.length > 0 && outputProblem === undefined
					? { turn: output.turn, open: Message.ShowFiles() }
					: null
			const matches = transcriptMatches(events, model.search)
			const index = matchIndex(matches, model.selectedMatch)
			const automation = session.automation_run
			const draftError =
				lengthError(model.draft, MAX_MESSAGE_TEXT_LENGTH) ??
				(imageDraftTooLarge(model.draft, model.images) ? imageDraftSizeError : undefined)
			const jumpToLatest =
				latestTranscriptMessage(events) === undefined
					? null
					: Button(h, { type: "button", variant: "ghost", size: "sm" })
							.on("click", Message.JumpToLatest())
							.children("Jump to latest")
			const send = () => Message.Send({ candidate: newIdempotencyKey() })
			const canSend =
				history !== undefined &&
				!model.sending &&
				!model.readingImages &&
				activity !== "waiting" &&
				(model.draft.trim() !== "" || model.images.length > 0) &&
				draftError === undefined
			const pendingTool = canReply
				? [...waiting].find(
						(id) => fold.calls.has(id) && answerOf(model.answers, id).state === "editing",
					)
				: undefined
			const reviewTool =
				pendingTool === undefined
					? null
					: Button(h, { type: "button", variant: "outline", size: "sm" })
							.on("click", Message.ReviewTool({ id: pendingTool }))
							.children(waiting.size === 1 ? "Review tool request" : "Review next tool request")
			const conversationReview = showingEvents ? null : reviewTool
			const answer = (id: string) => {
				if (!canReply || !waiting.has(id)) {
					return undefined
				}
				const state = answerOf(model.answers, id)
				return {
					draft: state.draft,
					fields: state.fields,
					failed: state.failed,
					selection: state.selection,
					error: state.error,
					disabled: state.state !== "editing",
					edited: (edit: AnswerEdit) => Message.EditAnswer({ id, edit }),
					send: (kind: AnswerKind, reply?: string) =>
						Message.Answer({
							id,
							kind,
							candidate: newIdempotencyKey(),
							...(reply === undefined ? {} : { reply }),
						}),
				}
			}
			return h.div.attrs(sx(styles.stack)).children(
				h.div.attrs(sx(styles.sessionHeader)).children(
					PageHeader(h, {
						title: title || "Untitled session",
						titleStyle: styles.sessionTitle,
						id: session.id,
						breadcrumb: [
							routeLink(h, origin.href, to(origin.href))
								.attrs(sx(ui.underlined))
								.children(origin.label),
						],
						accessory: [
							h.span
								.attr("role", "status")
								.children(Chip(h, label, tone, open && activity === "running")),
						],
						actions: [
							Button(h, { variant: "outline", size: "sm" })
								.ref(EventsTrigger)
								.attr("id", sessionRecordedEventsTriggerId)
								.attr("aria-expanded", showingEvents ? "true" : "false")
								.on("click", Message.ToggleDetails(showingEvents ? {} : { mode: "events" }))
								.children(showingEvents ? "Close recorded events" : "Recorded events"),
							showingEvents ? reviewTool : null,
						],
					}),
					accessFailure(h, h.queries.role, Message.RetryAccess()),
					SessionInspectorSummary(h, {
						props: { session, environmentName: environmentName ?? null },
						onEmit: { Link: ({ href }) => to(href) },
						fallback: (result) => loadingPart(h, result, "session summary"),
					}),
					!writable
						? null
						: h.div
								.attrs({
									role: "group",
									"aria-label": "Session actions",
									...sx(styles.sessionActions),
								})
								.children(
									routeLink(h, reuseHref, to(reuseHref))
										.attrs(sx(ui.underlined, styles.workspaceAction))
										.children("Copy setup"),
									routeLink(h, scheduleHref, to(scheduleHref))
										.attrs(sx(ui.underlined, styles.workspaceAction))
										.children("Schedule this session"),
									archived
										? null
										: h.div.attrs(sx(styles.lifecycleActions)).children(
												Button(h, { variant: "ghost", size: "sm" })
													.ref(RenameTrigger)
													.attrs({
														"aria-expanded": rename !== null ? "true" : "false",
														"aria-controls": rename === null ? undefined : renameFormId,
													})
													.disabled(reviewingArchive || rename !== null)
													.on("click", Message.OpenRename())
													.children("Rename"),
												Button(h, { variant: "ghost", size: "sm" })
													.ref(ArchiveTrigger)
													.attrs({
														"aria-expanded": reviewingArchive ? "true" : "false",
														"aria-controls": reviewingArchive ? archiveConfirmationId : undefined,
													})
													.disabled(reviewingArchive || rename !== null)
													.on("click", Message.ReviewArchive())
													.children("Archive"),
											),
								),
				),
				rename === null
					? null
					: SessionRename(h, {
							props: { id: renameFormId, saved: title, ...rename },
							onEmit: {
								Edited: Message.EditTitle,
								Saved: () => Message.SaveTitle(),
								Cancelled: () => Message.CancelRename(),
							},
							fallback: (result) => loadingPart(h, result, "title field"),
						}),
				writable && !archived && reviewingArchive
					? ArchiveConfirmation(h, {
							props: {
								id: archiveConfirmationId,
								pending: model.archive === "pending",
							},
							onEmit: {
								Confirm: () => Message.ConfirmArchive(),
								Cancel: () => Message.CancelArchive(),
							},
							fallback: (result) => loadingPart(h, result, "archive confirmation"),
						})
					: null,
				problem !== undefined && !problem.signedOut && !problem.unavailable
					? h.div
							.key("session-refresh")
							.children(
								Callout(h, "error", [
									problem.message,
									" ",
									retryButton(h, problem, Message.RetrySession()),
								]),
							)
					: null,
				review !== undefined && history !== undefined && (!open || !waiting.has(review))
					? Callout(h, "info", ["This tool request is no longer pending."])
					: null,
				model.reconnecting
					? Callout(h, "error", ["Live updates were interrupted. Reconnecting…"])
					: null,
				model.archiveError === null ? null : Callout(h, "error", [model.archiveError]),
				h.div.attrs(sx(styles.layout, showingEvents && styles.eventLayout)).children(
					showingEvents ? h.div.attrs(sx(styles.eventPanel)).children(diagnostics()) : null,
					h.div.attrs(conversationStyle).children(
						history === undefined
							? historyError === undefined
								? h.p.attr("role", "status").children("Loading session…")
								: Callout(h, "error", [
										historyError.message,
										" ",
										Button(h, { size: "sm", variant: "outline" })
											.on("click", Message.RetryHistory())
											.children("Retry history"),
									])
							: null,
						history === undefined
							? null
							: h.section.attrs({ "aria-label": "Conversation", ...sx(styles.stack) }).children(
									locatingTurn
										? h.p.attr("role", "status").children(`Finding turn ${turn}…`)
										: missingTurn &&
											  !hasEarlier &&
											  (session.status !== "running" || turn !== session.turn)
											? h.p.attrs(sx(ui.hint)).children(`Turn ${turn} activity is unavailable.`)
											: null,
									locatingTool
										? h.p.attr("role", "status").children("Finding tool call…")
										: missingTool
											? h.p.attrs(sx(ui.hint)).children("This tool call is unavailable.")
											: null,
									model.finding
										? SessionFind(h, {
												props: {
													text: model.search,
													index,
													count: matches.length,
													scope: model.searchingEarlier
														? "searching"
														: blocked
															? "unavailable"
															: hasEarlier
																? "partial"
																: "complete",
												},
												onEmit: {
													Changed: Message.SearchTranscript,
													Moved: Message.MoveTranscriptMatch,
													ToggledEarlier: () => Message.ToggleSearchEarlier(),
													Closed: () => Message.ToggleFind(),
												},
												fallback: (result) =>
													AsyncResult.isFailure(result)
														? Callout(h, "error", [
																"Could not open transcript search. ",
																Button(h, { variant: "ghost", size: "sm" })
																	.on("click", Message.ToggleFind())
																	.children("Close"),
															])
														: h.p.attr("role", "status").children("Loading search…"),
											})
										: h.div
												.attrs(sx(styles.conversationHeader))
												.children(
													h.h2.attrs(sx(ui.medium)).children("Conversation"),
													canReply ? null : jumpToLatest,
													conversationReview,
													Button(h, { variant: "ghost", size: "sm" })
														.ref(FindTrigger)
														.on("click", Message.ToggleFind())
														.children("Find in transcript"),
												),
									more !== undefined && more._tag !== "End"
										? h.div.onMount(KeepReadingPlace({})).children(
												Button(h, { variant: "ghost", size: "sm" })
													.disabled(more._tag === "Loading")
													.on("click", Message.LoadEarlier())
													.children("Load earlier messages"),
												olderError === null || unseen.length > 0
													? null
													: Callout(h, "error", [olderError]),
											)
										: null,
									SessionTranscript(
										h,
										events,
										model.preview,
										fold,
										answer,
										savedFiles,
										matches[index],
										{
											sessionId: session.id,
											selected:
												model.inspectedTurn === undefined ? (turn ?? null) : model.inspectedTurn,
											request,
											locatingRequest,
											focusSelection: model.inspectedTurn === undefined,
											focusTool: model.restoredAnswer ?? review,
											toolReview: showingEvents ? null : model.toolReview,
											tool,
											mcpAccounts: session.mcp_server_credentials,
											reviewRepositories:
												open && session.resources.some(({ type }) => type === "github_repository")
													? Message.ReviewRepositories()
													: undefined,
											select: (turn) => Message.InspectTurn({ turn }),
											loadEarlier: Message.LoadEarlier(),
											hasEarlier: blocked || hasEarlier,
											canLoadEarlier: !blocked && hasEarlier,
											loadingEarlier: more?._tag === "Loading",
										},
									),
								),
						open && (hasEarlier || historyError !== undefined || unprocessed.length > 0)
							? SessionQueue(h, {
									props: {
										sessionId: session.id,
										writable,
										senders: Object.fromEntries(
											unprocessed.flatMap(({ id, actor }) =>
												actor === undefined ? [] : [[id, actor]],
											),
										),
									},
									onEmit: { Acted: () => Message.ActedOnWaitingMessage() },
									fallback: (result) =>
										h.p
											.attr("role", "status")
											.children(
												result._tag === "Failure"
													? "Could not load the waiting messages. Reload to try again."
													: "Loading the waiting messages…",
											),
								})
							: null,
						canReply && unseen.length > 0
							? missingToolCall(h, olderError, blocked, more?._tag !== "End")
							: null,
						canReply && activity === "waiting" && waiting.size === 0
							? Callout(h, "info", [
									h.p.children(
										"A tool request is pending. Refresh to see it, or interrupt the turn.",
									),
									Button(h, { type: "button", variant: "outline", size: "sm" })
										.on("click", Message.RetryHistory())
										.children("Refresh tool request"),
								])
							: null,
						canReply && waiting.size > 0 && unseen.length === 0
							? Callout(h, "info", [
									h.p.children(
										`Answer ${waiting.size === 1 ? "the pending tool request" : `the ${waiting.size} pending tool requests`} before sending another message, or interrupt to end the turn.`,
									),
									conversationReview,
								])
							: null,
						!canReply && hasReply(model)
							? Callout(h, "info", [
									h.p.children(
										open
											? "This session is read-only. Copy your unsent draft before leaving."
											: "This session is closed. Copy your unsent draft before leaving.",
									),
									model.draft.trim() === ""
										? null
										: Textarea(h, { style: styles.composerInput })
												.attrs({ "aria-label": "Unsent message", readonly: "" })
												.value(model.draft),
									...model.images.map((image) =>
										h.a
											.attrs({
												href: `data:${image.mediaType};base64,${image.data}`,
												download: image.name,
											})
											.children(`Save ${image.name}`),
									),
									...Object.entries(model.answers).flatMap(([id, answer]) =>
										!hasAnswerDraft(answer)
											? []
											: [
													Textarea(h, { style: styles.composerInput })
														.attrs({ "aria-label": `Unsent answer for ${id}`, readonly: "" })
														.value(
															[
																answer.draft,
																...Object.entries(answer.fields).map(
																	([key, value]) => `${key}: ${value}`,
																),
																...answer.selection,
															]
																.filter(Boolean)
																.join("\n"),
														),
												],
									),
									Button(h, { type: "button", variant: "outline", size: "sm" })
										.disabled(model.sending)
										.on("click", Message.DiscardReply())
										.children("Discard draft"),
								])
							: null,
						canReply
							? h.form
									.attrs({ "data-reply-form": "", ...sx(styles.composer) })
									.onMount(MeasureComposer({}))
									.on("submit", send)
									.children(
										model.sendError === null ? null : Callout(h, "error", [model.sendError]),
										model.interruptError === null
											? null
											: Callout(h, "error", [model.interruptError]),
										Textarea(h, { invalid: draftError !== undefined, style: styles.composerInput })
											.ref(Composer)
											.attrs({
												"aria-label": "Message",
												"aria-describedby":
													draftError === undefined ? undefined : "session-message-error",
												placeholder: "Message",
											})
											.value(model.draft)
											.on("input", ({ value }) => Message.SetDraft({ text: value }))
											.on(
												"keydown",
												(event) =>
													event.key === "Enter" && (event.meta || event.ctrl) && !event.composing
														? send()
														: undefined,
												{ preventDefault: true },
											),
										draftError === undefined
											? null
											: h.p
													.attrs({
														id: "session-message-error",
														...sx(ui.controlError, styles.composerError),
													})
													.children(draftError),
										model.showImages
											? SessionImagePicker(h, {
													props: {
														images: model.images,
														text: model.draft,
														disabled: model.sending,
													},
													onEmit: {
														Changed: ({ images, reading }) =>
															Message.ImagesChanged({ images, reading }),
													},
													fallback: (result) => loadingPart(h, result, "image picker"),
												})
											: null,
										h.div.attrs(sx(styles.composerActions)).children(
											model.showImages
												? null
												: Button(h, {
														type: "button",
														size: "sm",
														variant: "ghost",
														style: styles.attachAction,
													})
														.disabled(model.sending)
														.on("click", Message.ShowImages())
														.children("Attach images"),
											jumpToLatest,
											activity !== "idle"
												? Button(h, { variant: "outline" })
														.disabled(model.interrupting)
														.on("click", () =>
															Message.Interrupt({ candidate: newIdempotencyKey() }),
														)
														.children("Interrupt")
												: null,
											Button(h, { type: "submit" })
												.attrs({
													"aria-keyshortcuts": "Control+Enter Meta+Enter",
													title: "Send (Ctrl or ⌘ + Enter)",
												})
												.disabled(!canSend)
												.children("Send"),
										),
									)
							: null,
					),
					h.aside
						.attrs({
							"aria-label": "Session activity and settings",
							...sx(styles.inspector, showingEvents && styles.eventSettings),
						})
						.children(
							automation === undefined
								? null
								: SessionAutomation(h, {
										props: {
											automationId: automation.automation_id,
											runId: automation.run_id,
											origin: origin.href,
										},
										onEmit: { Link: ({ href }) => to(href) },
									}),
							h.div.children(
								Button(h, { size: "sm", variant: "outline" })
									.attr("aria-expanded", details ? "true" : "false")
									.on(
										"click",
										details ? Message.ToggleDetails({}) : Message.ToggleDetails({ mode: "true" }),
									)
									.children(details ? "Hide details" : "Session details"),
							),
							details ? diagnostics() : null,
							SessionUsage(h, {
								props: {
									sessionId: session.id,
									running: open && session.status === "running",
									readOnly: !canReply,
									...(session.model_spend_limit_micro_usd === undefined
										? {}
										: { limit: session.model_spend_limit_micro_usd }),
								},
								fallback: (result) => loadingPart(h, result, "model usage"),
							}),
							open ||
								session.resources.length +
									session.machine_credentials.length +
									session.mcp_server_credentials.length >
									0
								? h.section
										.ref(ResourcesPanel)
										.attrs({ "aria-label": "Session resources", tabindex: "-1" })
										.children(
											SessionResources(h, {
												props: { session, open: canReply, expanded: model.resourcesOpen },
												onEmit: {
													Toggled: ({ open }) => Message.ToggleResources({ open }),
													Changed: () => Message.RetrySession(),
												},
												fallback: (result) => loadingPart(h, result, "resources"),
											}),
										)
								: null,
							h.section
								.ref(FilesPanel)
								.attrs({ "aria-label": "Files", tabindex: "-1" })
								.children(
									SessionOutput(h, {
										props: {
											writable,
											sessionId: session.id,
											turn: outputTurn,
											recovery: model.recovery,
											output,
											problem: outputProblem,
											waiting: outputs.waiting,
										},
										fallback: (result) => loadingPart(h, result, "saved files"),
									}),
								),
						),
				),
			)
		},
	})
	.pipe(
		Component.provide([
			ReadRole.layer,
			RetryRole.layer,
			ReadSession.layer,
			ReadSessionEnvironmentName.layer,
			ReadSessionHistory.layer,
			ReadOutputs.layer,
			RefreshSession.layer,
			RefreshSessionOutputs.layer,
			RestartSessionHistory.layer,
			WriteSession.layer,
			AfterSave.layer,
			Router.PatchSearch.layer,
		]),
	)

function missingToolCall(
	h: Html.H<Message>,
	error: string | null,
	blocked: boolean,
	more: boolean,
) {
	const problem = error ?? (blocked ? "Session history returned an invalid continuation." : null)
	return problem === null
		? Callout(h, "info", [
				more
					? "Loading the tool call waiting on you…"
					: "A tool call is waiting on you, but it is not in this session's history. Interrupt to end the turn.",
			])
		: Callout(h, "error", [
				`The tool call waiting on you could not be loaded: ${problem}`,
				" ",
				Button(h, { size: "sm", variant: "outline" })
					.on("click", Message.RetryHistory())
					.children("Try again"),
			])
}
