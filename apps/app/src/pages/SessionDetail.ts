import { MAX_MESSAGE_TEXT_LENGTH, MAX_TITLE_LENGTH } from "@checkfu/sdk/Limits"
import { Chip, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Head, Router, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { newIdempotencyKey } from "../api.ts"
import { mergeBySeq, transcriptEvents } from "../event-tail.ts"
import { signInSearch } from "../return-to.ts"
import { sessionOrigin } from "../session-origin.ts"
import {
	readSessionPosition,
	sessionPath,
	sessionRecordedEventsTriggerId,
} from "../session-navigation.ts"
import { denialLengthError, lengthError, MAX_RESULT_LENGTH } from "../session-errors.ts"
import { captureTurnOf } from "../session-capture.ts"
import { sessionTitle } from "../session-summary.ts"
import { answerKindOf, askUserQuestion, pickedSelection, sessionCallsOf } from "../tool-calls.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { loadFailure } from "../effect-ui/LoadFailure.ts"
import {
	blockDraftNavigation,
	hrefWith,
	Navigate,
	RetryDiscardedNavigation,
} from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import {
	imageDraftSizeError,
	imageDraftTooLarge,
	SessionImageDraft,
	sessionMessageBody,
} from "../effect-ui/SessionImages.ts"
import {
	AnswerKind,
	answerEvent,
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

const ArchiveConfirmation = Component.lazy("SessionArchiveConfirmation", () =>
	import("../effect-ui/ConfirmAction.ts").then(
		({ SessionArchiveConfirmation }) => SessionArchiveConfirmation,
	),
)
const SessionResources = Component.lazy("SessionResources", () =>
	import("./SessionResources.ts").then(({ SessionResources }) => SessionResources),
)
const SessionDiagnostics = Component.lazy("SessionDiagnostics", () =>
	import("./SessionDiagnostics.ts").then(({ SessionDiagnostics }) => SessionDiagnostics),
)
const SessionQueue = Component.lazy("SessionQueue", () =>
	import("./SessionQueue.ts").then(({ SessionQueue }) => SessionQueue),
)
const SessionFind = Component.lazy("SessionFind", () =>
	import("./SessionFind.ts").then(({ SessionFind }) => SessionFind),
)
const SessionOutput = Component.lazy("SessionOutput", () =>
	import("./SessionOutput.ts").then(({ SessionOutput }) => SessionOutput),
)
const SessionImagePicker = Component.lazy("SessionImagePicker", () =>
	import("./SessionImagePicker.ts").then(({ SessionImagePicker }) => SessionImagePicker),
)
const DraftDiscardDialog = Component.lazy("DraftDiscardDialog", () =>
	import("../effect-ui/DraftDiscardDialog.ts").then(({ DraftDiscardDialog }) => DraftDiscardDialog),
)
const SignIn = Component.lazy("SignIn", () => import("./SignIn.ts").then(({ SignIn }) => SignIn))
const ResourcesPanel = Html.ref("SessionDetail.resources", "section")
const FilesPanel = Html.ref("SessionDetail.files", "section")
const FindTrigger = Html.ref("SessionDetail.findTrigger", "button")
const EventsTrigger = Html.ref(sessionRecordedEventsTriggerId, "button")
const Composer = Html.ref("SessionDetail.composer", "textarea")
const ArchiveTrigger = Html.ref("SessionDetail.archiveTrigger", "button")
const archiveConfirmationId = "session-archive-confirmation"
const RenameTrigger = Html.ref("SessionDetail.renameTrigger", "button")
const RenameInput = Html.ref("SessionDetail.renameInput", "input")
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
	loadSessionInspector().then(({ SessionInspectorSummary }) => SessionInspectorSummary),
)
const SessionUsage = Component.lazy("SessionUsage", () =>
	loadSessionInspector().then(({ SessionUsage }) => SessionUsage),
)
const SessionAutomation = Component.lazy("SessionAutomation", () =>
	loadSessionInspector().then(({ SessionAutomation }) => SessionAutomation),
)

const desktop = "@media (min-width: 62rem)"
const wideEvents = "@media (min-width: 86rem)"
const singleColumn = "minmax(0, 1fr)"
const conversationColumns = "minmax(0, 1.9fr) minmax(16rem, 1fr)"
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
	renameForm: {
		display: "flex",
		flexDirection: "column",
		gap: space.md,
		maxWidth: "28rem",
		padding: space.lg,
		borderRadius: radius.lg,
		backgroundColor: color.muted,
	},
	renameActions: { display: "flex", flexWrap: "wrap", gap: space.sm },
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
const draftedAnswer = (answers: Readonly<Record<string, Answer>>) =>
	Object.entries(answers).find(
		([, answer]) =>
			answer.state !== "locked" &&
			(answer.draft !== "" ||
				Object.values(answer.fields).some((value) => value !== "") ||
				answer.failed ||
				answer.selection.length > 0 ||
				answer.submission !== null),
	)?.[0]

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	ReviewNavigation: { attempt: Router.Attempt },
	KeepEditing: {},
	DiscardDraft: {},
	ToggleDetails: { mode: Schema.optionalKey(Schema.Literals(["true", "events"])) },
	SessionObserved: {},
	HistoryObserved: {},
	Authenticated: {},
	Live: { activity: SessionActivity },
	RetrySession: {},
	RetryHistory: {},
	LoadEarlier: {},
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
	EditedField: { id: Schema.String, field: Schema.String, value: Schema.String },
	EditAnswer: { id: Schema.String, text: Schema.String },
	MarkFailed: { id: Schema.String, checked: Schema.Boolean },
	PickOption: { id: Schema.String, value: Schema.String, picked: Schema.Boolean },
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
	navigation: Schema.NullOr(Schema.Union([Router.Attempt, Schema.Literal("leaving")])),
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

const acceptsReply = (session: { readonly archived_at: string | null; readonly status: string }) =>
	session.archived_at === null && session.status !== "terminated"

const hasReply = (model: typeof Model.Type) =>
	model.draft.trim() !== "" ||
	model.images.length > 0 ||
	model.readingImages ||
	draftedAnswer(model.answers) !== undefined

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
			return session === undefined
				? []
				: [Head.title(`${sessionTitle(session) ?? "Untitled session"} · Checkfu`)]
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
			navigation: null,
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
			const archived = history?.items.some((event) => event.type === "session.archived") === true
			return [
				(session === undefined || acceptsReply(session)) &&
					model.navigation !== "leaving" &&
					hasReply(model) &&
					blockDraftNavigation("session-reply", (attempt) => Message.ReviewNavigation({ attempt })),
				!model.signInRequired &&
					history !== undefined &&
					!archived &&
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
			const { fold, waiting, unseen } = sessionCallsOf(events)
			const endedIn = (tail: typeof model.tail) =>
				tail.some(({ type }) => type === "session.status_terminated" || type === "session.archived")
			const open = session !== undefined && acceptsReply(session) && !endedIn(model.tail)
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
			const hasDraft = () => model.rename !== null || hasReply(model)
			const requestSignIn = () =>
				model.signInRequired
					? model
					: hasDraft()
						? $.evolve({ signInRequired: true, searchingEarlier: false })
						: $.run(redirect)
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
			const seekEarlier = seekEarlierTurn || seekEarlierTool || (open && unseen.length > 0)
			const showingEvents = details === "events"
			const setDetails = (mode?: "true" | "events") =>
				Router.patchSearch(
					DashboardRoute,
					{ _tag: "SessionDetail", params: { sessionId }, search: {} },
					{ details: mode },
				).pipe(Command.asNoop)
			switch (message._tag) {
				case "ReviewNavigation":
					return $.evolve({ navigation: message.attempt })
				case "KeepEditing":
					return $.evolve({ navigation: null })
				case "DiscardDraft": {
					const attempt = model.navigation
					return attempt === null || attempt === "leaving" || model.sending
						? model
						: $.evolve({ navigation: "leaving" as const }).run(
								RetryDiscardedNavigation.make({ attempt }).pipe(
									Command.map((outcome) =>
										outcome === "navigated" ? Component.noop : Message.KeepEditing(),
									),
								),
							)
				}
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
					if (
						session !== undefined &&
						session.archived_at !== null &&
						(model.archive !== "idle" || model.rename !== null)
					) {
						return $.evolve({ archive: "idle", archiveError: null, rename: null })
					}
					return seekEarlier && history?.more._tag === "Available" ? $.loadMore("history") : model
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
					const more = history?.more._tag
					if (model.searchingEarlier && more !== "Loading") {
						const searchingEarlier = more === "Available"
						const first = firstUnselected(events)
						const next = $.evolve({
							searchingEarlier,
							selectedMatch: first?.seq ?? model.selectedMatch,
						})
						const selected = first === undefined ? next : next.run(scrollToMatch(first.seq))
						return searchingEarlier ? selected.loadMore("history") : selected
					}
					if (seekEarlier && more === "Available") {
						return $.loadMore("history")
					}
					const first = firstUnselected(events)
					return first === undefined ? model : selectMatch(model.search, first.seq)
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
						...(model.rename !== null
							? [HtmlCommand.focus(RenameInput, () => Component.noop)]
							: restoredAnswer === null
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
					const first = firstUnselected(loaded)
					const next =
						first === undefined
							? $.evolve({ tail })
							: $.evolve({ tail, selectedMatch: first.seq }).run(scrollToMatch(first.seq))
					return open &&
						!endedIn(incoming) &&
						history?.more._tag === "Available" &&
						sessionCallsOf(loaded).unseen.length > 0
						? next.loadMore("history")
						: next
				}
				case "Connection":
					return $.evolve({ reconnecting: message.reconnecting })
				case "SnapshotChanged":
					return $.run(refresh)
				case "Captured":
				case "Recovered":
					return $.evolve({ recovery: model.recovery + 1 }).run(RefreshSessionOutputs.make())
				case "SignedOut":
					return requestSignIn()
				case "RetrySession":
					return $.run(refresh)
				case "RetryHistory":
					return history?.more._tag === "Failed"
						? $.loadMore("history")
						: $.run(RestartSessionHistory.make({ sessionId }))
				case "LoadEarlier":
					return $.loadMore("history")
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
					return $.run(
						HtmlCommand.scrollIntoView(LatestTranscriptMessage, () => Component.noop, {
							block: "end",
						}),
						HtmlCommand.focus(LatestTranscriptMessage, () => Component.noop, {
							preventScroll: true,
						}),
					)
				case "ReviewTool": {
					if (
						!open ||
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
						!open ||
						history === undefined ||
						model.sending ||
						model.readingImages ||
						waiting.size > 0 ||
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
					)
				}
				case "Interrupt": {
					if (
						!open ||
						model.interrupting ||
						(session?.status !== "running" && waiting.size === 0)
					) {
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
					return session === undefined ||
						session.archived_at !== null ||
						model.archive !== "idle" ||
						model.rename !== null
						? model
						: $.evolve({
								rename: { title: sessionTitle(session) ?? "", pending: false, error: null },
							}).run(HtmlCommand.focus(RenameInput, () => Component.noop))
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
					return session === undefined ||
						session.archived_at !== null ||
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
					return session === undefined ||
						session.archived_at !== null ||
						model.archive !== "idle" ||
						model.rename !== null
						? model
						: $.evolve({ archive: "review", archiveError: null })
				case "CancelArchive":
					return model.archive === "review"
						? $.evolve({ archive: "idle" }).run(
								HtmlCommand.focus(ArchiveTrigger, () => Component.noop),
							)
						: model
				case "ConfirmArchive":
					return session === undefined || session.archived_at !== null || model.archive !== "review"
						? model
						: $.evolve({ archive: "pending" }).run(write(SessionWrite.Archive()))
				case "EditedField":
				case "EditAnswer":
				case "MarkFailed": {
					const answer = answerOf(model.answers, message.id)
					if (!open || !waiting.has(message.id) || answer.state !== "editing") {
						return model
					}
					const next =
						message._tag === "EditedField"
							? { ...answer, fields: { ...answer.fields, [message.field]: message.value } }
							: message._tag === "EditAnswer"
								? { ...answer, draft: message.text }
								: { ...answer, failed: message.checked }
					return $.evolve({ answers: { ...model.answers, [message.id]: next } })
				}
				case "PickOption": {
					const answer = answerOf(model.answers, message.id)
					const call = fold.calls.get(message.id)
					const question = call === undefined ? undefined : askUserQuestion(call)
					if (
						!open ||
						!waiting.has(message.id) ||
						answer.state !== "editing" ||
						question === undefined
					) {
						return model
					}
					const selection = pickedSelection(
						question,
						answer.selection,
						message.value,
						message.picked,
					)
					return $.evolve({
						answers: { ...model.answers, [message.id]: { ...answer, selection } },
					})
				}
				case "Answer": {
					const { id, kind } = message
					const answer = answerOf(model.answers, id)
					const call = fold.calls.get(id)
					const value = message.reply ?? answer.draft
					if (
						model.signInRequired ||
						!open ||
						!waiting.has(id) ||
						call === undefined ||
						answer.state !== "editing" ||
						!answerKindOf(call).includes(kind) ||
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
						JSON.stringify(answerEvent(id, kind, value, answer.failed, answer.selection)),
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
						case "Send":
							return $.evolve({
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
									}).run(HtmlCommand.focus(RenameInput, () => Component.noop))
								: $.evolve({ rename: null }).run(
										HtmlCommand.focus(RenameTrigger, () => Component.noop),
									)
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
			const discard =
				model.navigation === null || model.navigation === "leaving"
					? null
					: DraftDiscardDialog(h, {
							props: { resource: "session", closing: false, pending: model.sending },
							onEmit: {
								KeepEditing: () => Message.KeepEditing(),
								Discard: () => Message.DiscardDraft(),
							},
							fallback: (result) =>
								result._tag === "Failure"
									? Button(h, { variant: "outline" })
											.on("click", Message.KeepEditing())
											.children("Draft warning unavailable. Keep editing")
									: h.p.attr("role", "status").children("Loading draft review…"),
						})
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
						fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
					}),
					discard,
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
			const { fold, waiting, unseen } = sessionCallsOf(events)
			const archived = session.archived_at !== null
			const rename = archived ? null : model.rename
			const title = sessionTitle(session) ?? ""
			const titleError =
				rename === null ? undefined : lengthError(rename.title.trim(), MAX_TITLE_LENGTH)
			const reviewingArchive = model.archive === "review" || model.archive === "pending"
			const open = acceptsReply(session)
			// Only a message that no turn has taken yet can be waiting, so other sessions are not asked.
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
						session,
						returnHref: origin.href,
						canChange: open && session.status === "idle" && waiting.size === 0 && !model.sending,
						eventView: showingEvents,
					},
					fallback: () => h.p.attr("role", "status").children("Loading session details…"),
				})
			const environmentName = valueOf(h.queries.environment)
			const scheduleHref = hrefWith("/automations/new", { from_session: session.id })
			const reuseHref = hrefWith("/sessions/new", { from_session: session.id })
			const statuses = {
				archived: ["Archived", "gray"],
				waiting: ["Waiting on you", "yellow"],
				running: ["Running", "blue"],
				idle: ["Idle", "green"],
				terminated: ["Terminated", "red"],
			} as const
			const [label, tone] =
				statuses[archived ? "archived" : waiting.size > 0 ? "waiting" : session.status]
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
				waiting.size === 0 &&
				(model.draft.trim() !== "" || model.images.length > 0) &&
				draftError === undefined
			const pendingTool = open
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
				if (!open || !waiting.has(id)) {
					return undefined
				}
				const state = answerOf(model.answers, id)
				return {
					draft: state.draft,
					fields: state.fields,
					editedField: (field: string, value: string) => Message.EditedField({ id, field, value }),
					failed: state.failed,
					selection: state.selection,
					error: state.error,
					disabled: state.state !== "editing",
					changed: (text: string) => Message.EditAnswer({ id, text }),
					markedFailed: (checked: boolean) => Message.MarkFailed({ id, checked }),
					picked: (value: string, picked: boolean) => Message.PickOption({ id, value, picked }),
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
				discard,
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
							Chip(h, label, tone, !archived && waiting.size === 0 && session.status === "running"),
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
					SessionInspectorSummary(h, {
						props: { session, environmentName: environmentName ?? null },
						onEmit: { Link: ({ href }) => to(href) },
						fallback: () => h.p.attr("role", "status").children("Loading session summary…"),
					}),
					h.div
						.attrs({ role: "group", "aria-label": "Session actions", ...sx(styles.sessionActions) })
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
					: h.form
							.attrs({ id: renameFormId, "aria-label": "Rename session", ...sx(styles.renameForm) })
							.on("submit", Message.SaveTitle())
							.on("keydown", ({ key, composing }) =>
								key === "Escape" && !composing ? Message.CancelRename() : undefined,
							)
							.children(
								Field(
									h,
									{
										id: "session-title",
										label: "Session title",
										description: "Leave blank to show Untitled session.",
										...(titleError === undefined ? {} : { error: titleError }),
									},
									(attrs) => [
										Input(h)
											.ref(RenameInput)
											.attrs({
												...attrs,
												maxlength: String(MAX_TITLE_LENGTH),
												readonly: rename.pending ? "" : undefined,
											})
											.value(rename.title)
											.on("input", ({ value }) => Message.EditTitle({ title: value })),
									],
								),
								rename.error === null ? null : Callout(h, "error", [rename.error]),
								h.div.attrs(sx(styles.renameActions)).children(
									Button(h, { type: "submit", size: "sm" })
										.disabled(
											rename.pending || rename.title.trim() === title || titleError !== undefined,
										)
										.children(rename.pending ? "Saving…" : "Save title"),
									Button(h, { variant: "ghost", size: "sm" })
										.disabled(rename.pending)
										.on("click", Message.CancelRename())
										.children("Cancel"),
								),
							),
				!archived && reviewingArchive
					? ArchiveConfirmation(h, {
							props: {
								id: archiveConfirmationId,
								pending: model.archive === "pending",
							},
							onEmit: {
								Confirm: () => Message.ConfirmArchive(),
								Cancel: () => Message.CancelArchive(),
							},
							fallback: () => h.p.attr("role", "status").children("Loading archive confirmation…"),
						})
					: null,
				review !== undefined && history !== undefined && (!open || !waiting.has(review))
					? Callout(h, "info", ["This tool request is no longer pending."])
					: null,
				model.reconnecting
					? Callout(h, "error", ["Live updates were interrupted. Reconnecting…"])
					: null,
				[model.sendError, model.interruptError, model.archiveError].flatMap((error, index) =>
					error === null ? [] : [h.div.key(String(index)).children(Callout(h, "error", [error]))],
				),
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
													open ? null : jumpToLatest,
													conversationReview,
													Button(h, { variant: "ghost", size: "sm" })
														.ref(FindTrigger)
														.on("click", Message.ToggleFind())
														.children("Find in transcript"),
												),
									more !== undefined && more._tag !== "End"
										? h.div.children(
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
						open && unprocessed.length > 0
							? SessionQueue(h, {
									props: {
										sessionId: session.id,
										senders: Object.fromEntries(
											unprocessed.flatMap(({ id, actor }) =>
												actor === undefined ? [] : [[id, actor]],
											),
										),
									},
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
						open && unseen.length > 0
							? missingToolCall(h, olderError, blocked, more?._tag !== "End")
							: null,
						open && waiting.size > 0 && unseen.length === 0
							? Callout(h, "info", [
									h.p.children(
										`Answer ${waiting.size === 1 ? "the pending tool request" : `the ${waiting.size} pending tool requests`} before sending another message, or interrupt to end the turn.`,
									),
									conversationReview,
								])
							: null,
						open
							? h.form
									.attrs(sx(styles.composer))
									.on("submit", send)
									.children(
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
													fallback: () =>
														h.p.attr("role", "status").children("Loading image picker…"),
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
											session.status === "running" || waiting.size > 0
												? Button(h, { variant: "outline" })
														.disabled(model.interrupting)
														.on("click", () =>
															Message.Interrupt({ candidate: newIdempotencyKey() }),
														)
														.children("Interrupt")
												: null,
											Button(h, { type: "submit" }).disabled(!canSend).children("Send"),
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
									running: !archived && session.status === "running",
									readOnly: archived || session.status === "terminated",
									...(session.model_spend_limit_micro_usd === undefined
										? {}
										: { limit: session.model_spend_limit_micro_usd }),
								},
								fallback: () => h.p.attr("role", "status").children("Loading model usage…"),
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
												props: { session, open, expanded: model.resourcesOpen },
												onEmit: {
													Toggled: ({ open }) => Message.ToggleResources({ open }),
													Changed: () => Message.RetrySession(),
												},
												fallback: () => h.p.attr("role", "status").children("Loading resources…"),
											}),
										)
								: null,
							h.section
								.ref(FilesPanel)
								.attrs({ "aria-label": "Files", tabindex: "-1" })
								.children(
									SessionOutput(h, {
										props: {
											sessionId: session.id,
											turn: outputTurn,
											recovery: model.recovery,
											output,
											problem: outputProblem,
											waiting: outputs.waiting,
										},
										fallback: () => h.p.attr("role", "status").children("Loading saved files…"),
									}),
								),
						),
				),
			)
		},
	})
	.pipe(
		Component.provide([
			ReadSession.layer,
			ReadSessionEnvironmentName.layer,
			ReadSessionHistory.layer,
			ReadOutputs.layer,
			RefreshSession.layer,
			RefreshSessionOutputs.layer,
			RestartSessionHistory.layer,
			WriteSession.layer,
			RetryDiscardedNavigation.layer,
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
