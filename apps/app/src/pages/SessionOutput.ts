import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, Subscription, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Option, Schema, Stream } from "effect"
import { sessionPanels } from "../session-panel-api.ts"
import type { JsonSessionOutputs } from "../session-details-api.ts"
import { actionLink, collectionError, CollectionError } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, listOf, valueOf } from "../effect-ui/query-result.ts"
import {
	LatestOutputs,
	RefreshSessionOutputs,
	SessionKey,
	SessionOutputsChanged,
} from "../effect-ui/SessionData.ts"
import {
	downloadProblem,
	DownloadResult,
	DownloadSavedFile,
} from "../effect-ui/SavedFileDownload.ts"
import { SignInNewTab } from "../effect-ui/SignInNewTab.ts"
import { byteSize } from "../artifact-view.ts"
import { previewKind } from "../file-preview-kind.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", rowGap: space.md },
	section: {
		display: "flex",
		flexDirection: "column",
		rowGap: space.md,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.lg,
	},
	toolbar: {
		display: "flex",
		flexWrap: "wrap",
		justifyContent: "space-between",
		alignItems: "center",
		gap: space.md,
	},
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
	file: {
		borderBottomWidth: { default: 1, ":last-child": 0 },
		borderBottomStyle: "solid",
		borderBottomColor: color.border,
	},
	files: { border: `1px solid ${color.border}`, borderRadius: radius.md },
	filename: { fontSize: font.sm, wordBreak: "break-all", fontWeight: 500 },
	image: { alignSelf: "flex-start", maxHeight: "24rem", maxWidth: "100%", objectFit: "contain" },
	preview: {
		overflow: "auto",
		maxHeight: "24rem",
		whiteSpace: "pre-wrap",
		overflowWrap: "break-word",
		fontSize: font.xs,
		padding: space.lg,
	},
	fileRow: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
		padding: space.lg,
	},
})

const RECHECK_DELAYS = [400, 800, 1600, 3200, 5000, 10_000, 15_000, 20_000] as const
type File = JsonSessionOutputs["files"][number]
type Capture = Awaited<ReturnType<typeof sessionPanels.outputHistory>>["data"][number]

const File = Schema.declare<File>(
	(value): value is File =>
		typeof value === "object" &&
		value !== null &&
		"id" in value &&
		typeof value.id === "string" &&
		"filename" in value &&
		typeof value.filename === "string" &&
		"origin" in value,
)
const Capture = Schema.declare<Capture>(
	(value): value is Capture =>
		typeof value === "object" &&
		value !== null &&
		"turn" in value &&
		"files" in value &&
		Array.isArray(value.files),
)

class ReadOutputHistory extends Query.InfiniteService<ReadOutputHistory>()(
	"dashboard/ReadOutputHistory",
	{
		args: SessionKey,
		page: Schema.Struct({
			data: Schema.Array(Capture),
			next_page: Schema.NullOr(Schema.String),
			cursor: Schema.NullOr(Schema.String),
		}),
		items: (page) => page.data,
		key: ({ turn }) => String(turn),
		cursor: Schema.String,
		next: (page, pages) =>
			Option.fromUndefinedOr(
				page.next_page === null || pages.some(({ cursor }) => cursor === page.next_page)
					? undefined
					: page.next_page,
			),
		error: CollectionError,
		staleTime: 0,
		tags: [SessionOutputsChanged],
	},
) {
	static readonly layer = this.toLayer(({ sessionId }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => ({
				...(await sessionPanels.outputHistory(sessionId, Option.getOrUndefined(cursor), signal)),
				cursor: Option.getOrNull(cursor),
			}),
			catch: collectionError,
		}),
	)
}

const PreviewResult = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("image"), source: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String, truncated: Schema.Boolean }),
])
class GetPreview extends Query.Service<GetPreview>()("dashboard/GetOutputPreview", {
	args: { file: File },
	success: PreviewResult,
	error: CollectionError,
	staleTime: 0,
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ file }) =>
		Effect.tryPromise({
			try: (signal) =>
				import("../file-preview.ts").then(({ loadFilePreview }) => loadFilePreview(file, signal)),
			catch: collectionError,
		}),
	)
}

class RefreshPreview extends Command.Service<RefreshPreview>()("dashboard/RefreshOutputPreview", {
	args: { file: File },
	invalidates: (args) => [GetPreview.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Message = UiSchema.TaggedEnum({
	ToggleHistory: {},
	Refresh: {},
	Recheck: {},
	Exhausted: {},
	More: {},
	Preview: { file: File, group: Schema.String },
	RetryPreview: {},
	Navigate: { href: Schema.String },
	Download: { file: File },
	Downloaded: { result: DownloadResult },
})
type Message = typeof Message.Type

/** A turn can save 500 files and skip more; the library pages through the rest. */
const FILES_SHOWN = 20
const SKIPPED_SHOWN = 5

const savedInTurn = ({ origin }: File) => (origin.type === "session" ? origin.turn : 0)

const canRecheck = (outputs: JsonSessionOutputs | undefined, turn: number) =>
	outputs !== undefined && outputs.turn < turn

export const SessionOutput = Html.component({
	name: "SessionOutput",
	props: Schema.Struct({
		writable: Schema.Boolean,
		...SessionKey,
		from: Schema.optionalKey(Schema.String),
		turn: Schema.Int,
		recovery: Schema.Int,
		output: Schema.optional(LatestOutputs),
		problem: Schema.optional(CollectionError),
		waiting: Schema.Boolean,
		heading: Schema.optionalKey(Schema.NullOr(Schema.String)),
		showHistory: Schema.optionalKey(Schema.Boolean),
	}),
	model: Schema.Struct({
		history: Schema.Boolean,
		file: Schema.NullOr(File),
		fileGroup: Schema.NullOr(Schema.String),
		downloading: Schema.Boolean,
		downloadIssue: DownloadResult,
		exhausted: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		history: {
			query: ReadOutputHistory,
			args: ({ model, props: { sessionId } }) => (model.history ? { sessionId } : undefined),
			restore: false,
		},
		preview: {
			query: GetPreview,
			args: ({ model }) => (model.file === null ? undefined : { file: model.file }),
			restore: false,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({
			history: false,
			file: null,
			fileGroup: null,
			downloading: false,
			downloadIssue: null,
			exhausted: null,
		}),
		subscriptions: ({ props: { turn, recovery, output, problem } }) => {
			return [
				canRecheck(output, turn) &&
					problem?.signedOut !== true &&
					Subscription.make("session-capture", [turn, recovery], () =>
						Stream.fromIterable(RECHECK_DELAYS).pipe(
							Stream.mapEffect((delay) => Effect.sleep(delay).pipe(Effect.as(Message.Recheck()))),
							Stream.concat(Stream.make(Message.Exhausted())),
						),
					),
			]
		},
		update: {
			ToggleHistory: ($) =>
				$.evolve(
					$.model.history && $.model.fileGroup?.startsWith("history:")
						? { history: false, file: null, fileGroup: null }
						: { history: !$.model.history },
				),
			Refresh: ($) => $.run(RefreshSessionOutputs.make()),
			Recheck: ($) => ($.props.waiting ? $.model : $.run(RefreshSessionOutputs.make())),
			Exhausted: ($) => $.evolve({ exhausted: `${$.props.turn}/${$.props.recovery}` }),
			More: ($) => $.loadMore("history"),
			Preview: ($, { file, group }) =>
				$.model.file?.id === file.id && $.model.fileGroup === group
					? $.evolve({ file: null, fileGroup: null })
					: $.evolve({ file, fileGroup: group }),
			RetryPreview: ($) =>
				$.model.file === null ? $.model : $.run(RefreshPreview.make({ file: $.model.file })),
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Download: ($, { file }) =>
				$.model.downloading
					? $.model
					: $.evolve({ downloading: true, downloadIssue: null }).run(
							Command.map(
								DownloadSavedFile.make({ id: file.id, filename: file.filename }),
								(result) => Message.Downloaded({ result }),
							),
						),
			Downloaded: ($, { result }) => {
				const next = $.evolve({ downloading: false, downloadIssue: result })
				return result?.stale === true ? next.run(RefreshSessionOutputs.make()) : next
			},
		},
		view: (h, model) => {
			const { output, problem, waiting } = h.props
			const capture = listOf(h.queries.history, ({ items }) => items)
			const captureError =
				errorOf(h.queries.history) ??
				(capture?.more._tag === "Failed" ? capture.more.error : undefined)
			const repeated = capture?.pages.at(-1)?.next_page
			const lagging = canRecheck(output, h.props.turn)
			const showing = model.file?.id
			const preview = valueOf(h.queries.preview)
			const previewError = errorOf(h.queries.preview)
			const library = hrefWith("/files", { session_id: h.props.sessionId, from: h.props.from })
			const list = (files: ReadonlyArray<File>, group: string): View.Content<Message> | null =>
				files.length === 0
					? null
					: h.div.attrs(sx(styles.stack)).children(
							files.length <= FILES_SHOWN
								? null
								: h.p
										.attrs(sx(ui.hint))
										.children(
											`The newest ${FILES_SHOWN} of ${files.length} files. `,
											actionLink(
												h,
												library,
												Message.Navigate({ href: library }),
												"outline",
											).children("See all files of this session"),
										),
							h.ul.attrs(sx(styles.files)).children(
								files
									.toSorted((left, right) => savedInTurn(right) - savedInTurn(left))
									.slice(0, FILES_SHOWN)
									.map((file) => {
										const sessionHref = hrefWith("/sessions/new", {
											file: file.id,
											from: h.props.from,
										})
										const automationHref = hrefWith("/automations/new", { file: file.id })
										const open = showing === file.id && model.fileGroup === group
										return h.li
											.key(file.id)
											.attrs(sx(styles.file))
											.children(
												h.div.attrs(sx(styles.fileRow)).children(
													h.div
														.attrs(sx(ui.shrinkable))
														.children(
															h.p.attrs(sx(styles.filename)).children(file.filename),
															h.p
																.attrs(sx(ui.caption))
																.children(
																	byteSize(file.size),
																	file.origin.type === "session"
																		? ` · Turn ${file.origin.turn} · ${file.origin.path}`
																		: "",
																),
														),
													h.div.attrs(sx(styles.row)).children(
														previewKind(file) === undefined
															? null
															: Button(h, { variant: "ghost", size: "sm" })
																	.attrs({
																		"aria-label": `Preview ${file.filename}`,
																		"aria-expanded": open ? "true" : "false",
																	})
																	.on("click", Message.Preview({ file, group }))
																	.children(open ? "Hide preview" : "Preview"),
														!h.props.writable
															? null
															: actionLink(
																	h,
																	sessionHref,
																	Message.Navigate({ href: sessionHref }),
																	"outline",
																)
																	.attr("aria-label", `Use in new session: ${file.filename}`)
																	.children("Use in new session"),
														!h.props.writable
															? null
															: actionLink(
																	h,
																	automationHref,
																	Message.Navigate({ href: automationHref }),
																	"outline",
																)
																	.attr("aria-label", `Use in new automation: ${file.filename}`)
																	.children("Use in new automation"),
														Button(h, { variant: "outline", size: "sm" })
															.attr("aria-label", `Download ${file.filename}`)
															.disabled(model.downloading)
															.on("click", Message.Download({ file }))
															.children("Download"),
													),
												),
												!open
													? null
													: h.div
															.attrs({
																"aria-label": `Preview of ${file.filename}`,
																...sx(styles.stack),
															})
															.children(
																previewError === undefined
																	? null
																	: Callout(h, "error", [
																			previewError.message,
																			" ",
																			Button(h, { variant: "ghost", size: "sm" })
																				.on("click", Message.RetryPreview())
																				.children("Retry preview"),
																		]),
																preview === undefined
																	? previewError === undefined
																		? h.p.attr("role", "status").children("Loading preview…")
																		: null
																	: preview.kind === "image"
																		? h.img.attrs({
																				src: preview.source,
																				alt: file.filename,
																				...sx(styles.image),
																			})
																		: h.div.children(
																				h.pre
																					.attrs(sx(styles.preview))
																					.children(h.code.children(preview.text)),
																				preview.truncated
																					? h.p
																							.attrs(sx(ui.caption))
																							.children(
																								"Showing the first 64 KiB. Download the file for the complete contents.",
																							)
																					: null,
																			),
															),
											)
									}),
							),
						)
			return h.div.attrs(sx(styles.stack)).children(
				h.props.heading === null &&
					h.props.showHistory === false &&
					!lagging &&
					problem === undefined
					? null
					: h.div.attrs(sx(styles.toolbar)).children(
							h.props.heading === null
								? null
								: h.h2.attrs(sx(ui.label)).children(h.props.heading ?? "Files"),
							h.div.attrs(sx(styles.row)).children(
								h.props.showHistory === false
									? null
									: Button(h, { variant: "ghost", size: "sm" })
											.attr("aria-expanded", model.history ? "true" : "false")
											.on("click", Message.ToggleHistory())
											.children(model.history ? "Hide output history" : "Output history"),
								h.props.showHistory === false
									? null
									: actionLink(h, library, Message.Navigate({ href: library }), "outline").children(
											"Browse session files",
										),
								lagging || problem !== undefined
									? Button(h, { variant: "ghost", size: "sm" })
											.disabled(waiting)
											.on("click", Message.Refresh())
											.children(problem === undefined ? "Refresh files" : "Retry files")
									: null,
							),
						),
				output === undefined && problem === undefined
					? h.p.attr("role", "status").children("Loading saved files…")
					: null,
				problem === undefined
					? null
					: Callout(h, "error", [
							problem.signedOut
								? h.span.children("Sign in again to see saved files. ", SignInNewTab(h))
								: "Could not load saved files.",
						]),
				!lagging
					? null
					: h.p
							.attrs({ role: "status", ...sx(ui.hint) })
							.children(
								model.exhausted === `${h.props.turn}/${h.props.recovery}`
									? `Automatic checks stopped. Check again for files from turn ${h.props.turn}.`
									: `Waiting for files from turn ${h.props.turn}…`,
							),
				output === undefined
					? null
					: [
							output.status === "none"
								? lagging
									? null
									: h.p.attrs(sx(ui.hint)).children("No files saved yet.")
								: captureSummary(h, output, "latest"),
							output.status === "skipped" && output.files.length > 0
								? h.p.attrs(sx(ui.label)).children("Previously saved files")
								: null,
							list(output.files, "latest"),
						],
				!model.history
					? null
					: h.section.attrs({ "aria-label": "Output history", ...sx(styles.section) }).children(
							h.div
								.attrs(sx(styles.toolbar))
								.children(
									h.h3.attrs(sx(ui.label)).children("Output history"),
									Button(h, { variant: "ghost", size: "sm" })
										.disabled(h.queries.history.waiting)
										.on("click", Message.Refresh())
										.children("Refresh history"),
								),
							captureError === undefined ? null : Callout(h, "error", [captureError.message]),
							repeated !== undefined &&
								repeated !== null &&
								capture?.pages.some(({ cursor }) => cursor === repeated)
								? Callout(h, "error", [
										"The history repeated a page. Refresh history to try again.",
									])
								: null,
							capture === undefined && captureError === undefined
								? h.p.attr("role", "status").children("Loading output history…")
								: null,
							capture?.items.length === 0 ? h.p.children("No output captures yet.") : null,
							capture?.items.map((item) =>
								h.section
									.key(String(item.turn))
									.attrs({
										"aria-label": `Output capture from turn ${item.turn}`,
										...sx(styles.stack),
									})
									.children(
										captureSummary(h, item, "history"),
										list(item.files, `history:${item.turn}`),
									),
							),
							capture === undefined || capture.more._tag === "End"
								? null
								: Button(h, { variant: "outline", size: "sm" })
										.disabled(capture.more._tag === "Loading")
										.on("click", Message.More())
										.children("Older captures"),
						),
				model.downloadIssue === null ? null : downloadProblem(h, model.downloadIssue),
			)
		},
	})
	.pipe(
		Component.provide([
			ReadOutputHistory.layer,
			GetPreview.layer,
			RefreshPreview.layer,
			DownloadSavedFile.layer,
			RefreshSessionOutputs.layer,
		]),
	)

function captureSummary(
	h: Html.H<Message>,
	output: JsonSessionOutputs | Capture,
	position: "latest" | "history",
) {
	const history = position === "history"
	const emptyCapture = output.status === "saved" && output.files.length === 0
	const label =
		output.status === "saved" ? (emptyCapture ? "No files available" : "Saved") : "Capture skipped"
	const summary = history
		? `Turn ${output.turn} · ${label}`
		: `${label} ${emptyCapture ? "from" : "in"} turn ${output.turn}`
	const skipped = () =>
		h.ul
			.attrs({
				"aria-label": history ? `Skipped files from turn ${output.turn}` : "Skipped files",
				...sx(ui.hint),
			})
			.children(
				output.skipped.map(({ path, reason }) => h.li.key(path).children(`${path} · ${reason}`)),
			)
	return h.div.attrs(sx(styles.stack)).children(
		h.p
			.attrs(sx(ui.hint))
			.children(
				summary,
				output.recorded_at === null
					? null
					: [
							" · ",
							h.time
								.attr("datetime", output.recorded_at)
								.children(new Date(output.recorded_at).toLocaleString()),
						],
			),
		output.reason === null ? null : h.p.attrs(sx(ui.body)).children(output.reason),
		output.status === "skipped" && output.files.length === 0
			? h.p
					.attrs(sx(ui.hint))
					.children(
						history
							? "No saved files are available for this capture."
							: "No saved files are available.",
					)
			: null,
		output.skipped.length === 0
			? null
			: output.skipped.length <= SKIPPED_SHOWN
				? skipped()
				: // One entry can stand for a folder, or for every file past the cap, so this counts no files.
					h.details.children(
						h.summary.children(`Not everything was saved (${output.skipped.length} reasons)`),
						skipped(),
					),
	)
}
