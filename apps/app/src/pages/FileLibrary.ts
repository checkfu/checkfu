import { filesDelete } from "@checkfu/sdk/fetch"
import { MAX_FILE_NAME_LENGTH } from "@checkfu/sdk/Limits"
import { DataTable, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Head, Mount, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { ApiError, apiRequest, checkfu } from "../api.ts"
import {
	actionLink,
	CollectionError,
	collectionError,
	routeLink,
	SavedFilesChanged,
} from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, listOf, valueOf } from "../effect-ui/query-result.ts"
import {
	downloadProblem,
	DownloadResult,
	DownloadSavedFile,
} from "../effect-ui/SavedFileDownload.ts"
import { ListSavedFiles, ReloadSavedFiles } from "../effect-ui/SavedFilesData.ts"
import { byteSize } from "../artifact-view.ts"
import { previewKind } from "../file-preview-kind.ts"
import { automationRunOrigin } from "../automation-run-origin.ts"
import { signInSearch } from "../return-to.ts"
import { sessionPath } from "../session-navigation.ts"
import { WorkspaceFileUpload } from "./WorkspaceFiles.ts"

const FileDeleteReview = Component.lazy("FileDeleteReview", () =>
	import("./FileDeleteReview.ts").then((module) => module.FileDeleteReview),
)

const CopyFileId = Component.lazy("CopySavedFileId", () =>
	import("@checkfu/ui/clipboard").then(({ CopyButton }) => CopyButton),
)

const styles = stylex.create({
	searchBar: { alignItems: "flex-end" },
	panelHeader: { justifyContent: "space-between" },
	stack: { display: "flex", flexDirection: "column", gap: space.lg, minWidth: 0 },
	row: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
	search: { flex: "1 1 15rem", minWidth: 0, maxWidth: "29rem" },
	upload: { maxWidth: "29rem" },
	columns: {
		display: "grid",
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			"@media (min-width: 70rem)": "minmax(0, 1.3fr) minmax(0, 1fr)",
		},
		gridTemplateAreas: {
			default: '"details" "list"',
			"@media (min-width: 70rem)": '"list details"',
		},
		alignItems: "start",
		gap: space.lg,
	},
	list: { gridArea: "list" },
	panel: {
		gridArea: "details",
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.lg,
	},
	name: { overflowWrap: "anywhere", whiteSpace: "normal" },
	selected: { fontWeight: 600 },
	fileName: { display: "flex", flexDirection: "column", alignItems: "start", gap: space.xs },
	saved: { whiteSpace: "normal" },
	preview: {
		backgroundColor: color.muted,
		borderRadius: radius.md,
		padding: space.md,
		overflow: "auto",
		maxHeight: "24rem",
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere",
	},
	image: { maxWidth: "100%", maxHeight: "24rem", alignSelf: "start", objectFit: "contain" },
})

const FileKey = { id: Schema.String }
const FilePreviewInput = Schema.Struct({
	...FileKey,
	content_type: Schema.String,
	size: Schema.Int,
})
const FileEntry = Schema.Struct({
	...FilePreviewInput.fields,
	filename: Schema.String,
	created_at: Schema.String,
	expires_at: Schema.NullOr(Schema.String),
	origin: Schema.Union([
		Schema.Struct({ type: Schema.Literal("upload") }),
		Schema.Struct({
			type: Schema.Literal("session"),
			session_id: Schema.String,
			turn: Schema.Int,
			path: Schema.String,
		}),
	]),
})
class ReadFile extends Query.Service<ReadFile>()("dashboard/FileLibrary/ReadFile", {
	args: FileKey,
	success: FileEntry,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.files.retrieve(id, signal),
			catch: collectionError,
		}),
	)
}

const PreviewResult = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("image"), source: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("text"), text: Schema.String, truncated: Schema.Boolean }),
])
class ReadPreview extends Query.Service<ReadPreview>()("dashboard/FileLibrary/ReadPreview", {
	args: FilePreviewInput.fields,
	success: PreviewResult,
	error: CollectionError,
	staleTime: 0,
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer((file) =>
		Effect.tryPromise({
			try: (signal) =>
				import("../file-preview.ts").then(({ loadFilePreview }) => loadFilePreview(file, signal)),
			catch: collectionError,
		}),
	)
}
class RefreshFile extends Command.Service<RefreshFile>()("dashboard/FileLibrary/RefreshFile", {
	args: FileKey,
	invalidates: (args) => [ReadFile.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
class RefreshPreview extends Command.Service<RefreshPreview>()(
	"dashboard/FileLibrary/RefreshPreview",
	{
		args: FilePreviewInput.fields,
		invalidates: (args) => [ReadPreview.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const ReviewedFile = { ...FileKey, filename: Schema.String }
const placeOf = ({ name, path }: { readonly name: string; readonly path?: string }) => path ?? name
const DownloadState = Schema.Struct({ ...FileKey, pending: Schema.Boolean, issue: DownloadResult })
const DeleteIssue = Schema.Struct({ ...CollectionError.fields, uncertain: Schema.Boolean })
const Deletion = Schema.Struct({
	...ReviewedFile,
	pending: Schema.Boolean,
	issue: Schema.NullOr(DeleteIssue),
})
class DeleteSavedFile extends Command.Service<DeleteSavedFile>()("dashboard/DeleteSavedFile", {
	args: FileKey,
	error: DeleteIssue,
	invalidates: ({ id }) => [ReadFile.entry({ id }), SavedFilesChanged],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const receipt = await apiRequest(filesDelete, { path: { file_id: id }, signal })
				if (receipt.id !== id) {
					throw new Error("The delete response identified a different File.")
				}
			},
			catch: (error) => ({
				...collectionError(error),
				uncertain:
					!(error instanceof ApiError) ||
					error.status === 408 ||
					error.status === 429 ||
					error.status >= 500,
			}),
		}),
	)
}

const Message = UiSchema.TaggedEnum({
	Go: { href: Schema.String },
	Close: { id: Schema.String },
	FocusFile: { id: Schema.String },
	FocusSearch: {},
	FocusClose: {},
	ToggleUpload: {},
	Uploaded: { id: Schema.String },
	UploadBlocked: { blocked: Schema.Boolean },
	Change: { draft: Schema.String },
	Search: {},
	Clear: {},
	More: {},
	RetryList: {},
	RetryFile: { id: Schema.String },
	RetryPreview: FilePreviewInput.fields,
	Download: ReviewedFile,
	Downloaded: { ...FileKey, result: DownloadResult },
	AskDelete: ReviewedFile,
	CancelDelete: FileKey,
	Delete: FileKey,
	Deleted: ReviewedFile,
	DeleteFailed: { ...FileKey, issue: DeleteIssue },
})
const Events = UiSchema.TaggedEnum({ ChangedUpload: { pending: Schema.Boolean } })

type Message = typeof Message.Type
const FileRowLink = Html.ref("FileLibrary.file", "a")
const SearchInput = Html.ref("FileLibrary.search", "input")
const DeleteTrigger = Html.ref("FileLibrary.delete", "button")
const CloseDetails = Html.ref("FileLibrary.close", "a")
const uploadPanelId = "file-library-upload"
const FocusDetails = Mount.make("FileLibrary.FocusDetails", {}, (element: HTMLHeadingElement) =>
	Effect.sync(() => {
		element.focus()
		return Component.noop
	}),
)

const Search = Schema.Struct({
	filename: Schema.optionalKey(Schema.String),
	from: Schema.optionalKey(Schema.String),
	session_id: Schema.optionalKey(Schema.String),
	file: Schema.optionalKey(Schema.String),
})
type Search = typeof Search.Type

const searchArgs = ({ filename, session_id }: Search) => ({
	filename: filename?.trim().slice(0, MAX_FILE_NAME_LENGTH) ?? "",
	...(session_id ? { session_id } : {}),
})
const libraryHref = (search: Search, file?: string) => {
	const { filename, session_id } = searchArgs(search)
	return hrefWith("/files", {
		filename: filename || undefined,
		file,
		session_id,
		from: session_id === undefined ? undefined : automationRunOrigin(search.from)?.href,
	})
}
const fileIsInSession = (file: typeof FileEntry.Type, session: string | undefined) =>
	!session || (file.origin.type === "session" && file.origin.session_id === session)

export const FileLibrary = Html.component({
	name: "FileLibrary",
	props: Search,
	model: Schema.Struct({
		draft: Schema.NullOr(Schema.String),
		uploadOpen: Schema.Boolean,
		uploadBlocked: Schema.Boolean,
		download: Schema.NullOr(DownloadState),
		deletion: Schema.NullOr(Deletion),
		deleted: Schema.NullOr(Schema.Struct(ReviewedFile)),
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		files: {
			query: ListSavedFiles,
			args: ({ props }) => searchArgs(props),
			dropPrevious: true,
		},
		file: {
			query: ReadFile,
			args: ({ props }) => (props.file ? { id: props.file } : undefined),
			dropPrevious: true,
		},
		preview: {
			query: ReadPreview,
			args: ({ props, queries }) => {
				const file = valueOf(queries.file)
				return file === undefined ||
					!fileIsInSession(file, props.session_id) ||
					previewKind(file) === undefined
					? undefined
					: {
							id: file.id,
							content_type: file.content_type,
							size: file.size,
						}
			},
			dropPrevious: true,
		},
	},
})
	.make({
		head: ({ props, queries }) => {
			const file = valueOf(queries.file)
			if (
				file !== undefined &&
				fileIsInSession(file, props.session_id) &&
				errorOf(queries.file)?.signedOut !== true
			) {
				return [Head.title(`${file.filename} · Checkfu`)]
			}
			return props.session_id ? [Head.title("Session files · Checkfu")] : []
		},
		init: () => ({
			draft: null,
			uploadOpen: false,
			uploadBlocked: false,
			download: null,
			deletion: null,
			deleted: null,
		}),
		update: {
			Go: ($, { href }) =>
				$.evolve({
					draft: null,
					deletion: $.model.deletion?.pending === true ? $.model.deletion : null,
				}).run(Navigate.make({ href })),
			Close: ($, { id }) =>
				$.evolve({
					draft: null,
					deletion: $.model.deletion?.pending === true ? $.model.deletion : null,
				}).run(
					Command.map(Navigate.make({ href: libraryHref($.props) }), () =>
						Message.FocusFile({ id }),
					),
				),
			FocusFile: ($, { id }) =>
				$.run(
					HtmlCommand.focus(FileRowLink.at(id), ({ found }) =>
						found ? Component.noop : Message.FocusSearch(),
					),
				),
			FocusSearch: ($) => $.run(HtmlCommand.focus(SearchInput, () => Component.noop)),
			ToggleUpload: ($) =>
				$.model.uploadBlocked ? $.model : $.evolve({ uploadOpen: !$.model.uploadOpen }),
			Uploaded: ($, { id }) =>
				$.evolve({ draft: null, uploadOpen: false, uploadBlocked: false })
					.emit(Events.ChangedUpload({ pending: false }))
					.run(Navigate.make({ href: libraryHref({}, id) })),
			UploadBlocked: ($, { blocked }) =>
				$.evolve({ uploadBlocked: blocked }).emit(Events.ChangedUpload({ pending: blocked })),
			Change: ($, { draft }) => $.evolve({ draft }),
			Search: ($) =>
				$.evolve({ draft: null }).run(
					Navigate.make({
						href: libraryHref({ ...$.props, filename: $.model.draft ?? $.props.filename ?? "" }),
					}),
				),
			Clear: ($) =>
				$.evolve({ draft: null }).run(
					Command.map(Navigate.make({ href: libraryHref({ ...$.props, filename: "" }) }), () =>
						Message.FocusSearch(),
					),
				),
			More: ($) => $.loadMore("files"),
			RetryList: ($) => $.run(ReloadSavedFiles.make(searchArgs($.props))),
			RetryFile: ($, args) => $.run(RefreshFile.make({ id: args.id })),
			RetryPreview: ($, args) =>
				$.run(
					RefreshPreview.make({ id: args.id, size: args.size, content_type: args.content_type }),
				),
			Download: ($, { id, filename }) =>
				id !== $.props.file || ($.model.download?.id === id && $.model.download.pending)
					? $.model
					: $.evolve({ download: { id, pending: true, issue: null } }).run(
							Command.map(DownloadSavedFile.make({ id, filename }), (result) =>
								Message.Downloaded({ id, result }),
							),
						),
			Downloaded: ($, { id, result }) => {
				if ($.model.download?.id !== id) {
					return $.model
				}
				const next = $.evolve({
					download: result === null ? null : { id, pending: false, issue: result },
				})
				return result?.stale === true
					? next.run(RefreshFile.make({ id }), ReloadSavedFiles.make(searchArgs($.props)))
					: next
			},
			AskDelete: ($, { id, filename }) =>
				id === $.props.file && $.model.deletion?.pending !== true
					? $.evolve({ deletion: { id, filename, pending: false, issue: null }, deleted: null })
					: $.model,
			CancelDelete: ($, { id }) => {
				const deletion = $.model.deletion
				if (deletion?.id !== id || deletion.pending) {
					return $.model
				}
				const next = $.evolve({ deletion: null }).run(
					HtmlCommand.focus(DeleteTrigger, ({ found }) =>
						found ? Component.noop : Message.FocusClose(),
					),
				)
				return deletion.issue?.uncertain === true
					? next.run(RefreshFile.make({ id }), ReloadSavedFiles.make(searchArgs($.props)))
					: next
			},
			FocusClose: ($) => $.run(HtmlCommand.focus(CloseDetails, () => Component.noop)),
			Delete: ($, { id }) => {
				const deletion = $.model.deletion
				if (id !== $.props.file || deletion?.id !== id || deletion.pending) {
					return $.model
				}
				return $.evolve({ deletion: { ...deletion, pending: true } }).run(
					DeleteSavedFile.make({ id }).pipe(
						Command.match({
							onSuccess: () => Message.Deleted({ id, filename: deletion.filename }),
							onFailure: (issue) => Message.DeleteFailed({ id, issue }),
						}),
					),
				)
			},
			Deleted: ($, { id, filename }) => {
				const next = $.evolve({ deletion: null, deleted: { id, filename } })
				return $.props.file === id
					? next.run(
							Command.map(Navigate.make({ href: libraryHref($.props), replace: true }), () =>
								Message.FocusSearch(),
							),
						)
					: next
			},
			DeleteFailed: ($, { id, issue }) =>
				$.model.deletion?.id === id
					? $.evolve({
							deletion: {
								...$.model.deletion,
								pending: false,
								issue: {
									...issue,
									uncertain: issue.uncertain || $.model.deletion.issue?.uncertain === true,
								},
							},
						})
					: $.model,
		},
		view: (h, { draft, uploadOpen, uploadBlocked, download, deletion, deleted }) => {
			const { filename, session_id: session } = searchArgs(h.props)
			const origin = automationRunOrigin(h.props.from)
			const id = h.props.file || undefined
			const currentDownload = download?.id === id ? download : null
			const listError = errorOf(h.queries.files)
			const files =
				listError?.signedOut === true ? undefined : listOf(h.queries.files, ({ items }) => items)
			const readFile = valueOf(h.queries.file)
			const file =
				readFile !== undefined && fileIsInSession(readFile, session) ? readFile : undefined
			const fileError = errorOf(h.queries.file)
			const confirming = id !== undefined && deletion?.id === id ? deletion : undefined
			const deleteIssue = confirming?.issue
			const deleteProblem =
				deleteIssue === null || deleteIssue === undefined
					? null
					: deleteIssue.signedOut
						? "Your sign-in expired. Return here to retry after signing in."
						: deleteIssue.uncertain
							? "The deletion may have completed. Retry to check the same File."
							: deleteIssue.message
			const source =
				file?.origin.type === "session"
					? {
							href: sessionPath(file.origin.session_id, {
								from: libraryHref(h.props, id),
								turn: file.origin.turn,
							}),
							label: `Session · Turn ${file.origin.turn}`,
						}
					: undefined
			const openSession = hrefWith("/sessions/new", { file: id, from: libraryHref(h.props, id) })
			const openAutomation = hrefWith("/automations/new", { file: id })
			const createArtifact = hrefWith("/artifacts/new", { file: id })
			const preview = valueOf(h.queries.preview)
			const previewError = errorOf(h.queries.preview)
			const link = (href: string, text: string) =>
				routeLink(h, href, Message.Go({ href })).attrs(sx(ui.link)).children(text)
			const errorNotice = (error: typeof CollectionError.Type, retry: Message) =>
				uploadBlocked && error.signedOut
					? null
					: Callout(h, "error", [
							error.message,
							" ",
							error.signedOut
								? link(
										hrefWith("/sign-in", signInSearch(libraryHref(h.props, id))),
										"Sign in again",
									)
								: Button(h, { size: "sm", variant: "outline" })
										.on("click", retry)
										.children("Try again"),
						])
			const rows = files?.items.filter(({ id }) => id !== deleted?.id) ?? []
			const nameCounts = new Map<string, number>()
			for (const row of rows) {
				nameCounts.set(placeOf(row), (nameCounts.get(placeOf(row)) ?? 0) + 1)
			}
			const savedAt = (iso: string) =>
				h.time.attr("datetime", iso).children(
					new Date(iso).toLocaleString(undefined, {
						dateStyle: "medium",
						timeStyle: "medium",
					}),
				)
			const list = h.div.attrs(sx(styles.stack, styles.list)).children(
				listError === undefined ? null : errorNotice(listError, Message.RetryList()),
				files === undefined && listError !== undefined
					? null
					: DataTable(h, {
							...(files === undefined ? { pending: 5 } : {}),
							label: "Saved Files",
							stackOnSmall: true,
							rows,
							rowKey: ({ id }) => id,
							empty:
								filename !== ""
									? "No saved Files match your search."
									: session === undefined
										? "No saved Files yet."
										: "This session has no saved files.",
							columns: [
								{
									key: "name",
									heading: "Name",
									cell: (row) => {
										const idLabel =
											(nameCounts.get(placeOf(row)) ?? 0) > 1 ? `saved-file-${row.id}` : undefined
										const folder =
											row.path === undefined || row.path === row.name ? undefined : row.path
										return h.div.attrs(sx(styles.fileName)).children(
											link(libraryHref(h.props, row.id), row.name)
												.ref(FileRowLink.at(row.id))
												.attrs({
													...(row.id === id ? { "aria-current": "true" } : {}),
													"aria-describedby": idLabel,
													...sx(styles.name, row.id === id && styles.selected),
												}),
											folder === undefined ? null : h.span.attrs(sx(ui.codeMuted)).children(folder),
											idLabel === undefined
												? null
												: h.span
														.attrs({ id: idLabel, title: row.id, ...sx(ui.codeMuted) })
														.children(shortId(row.id)),
										)
									},
								},
								{
									key: "origin",
									heading: session === undefined ? "Source" : "Turn",
									cell: (row) =>
										session === undefined || row.turn === undefined ? row.origin : String(row.turn),
								},
								{ key: "size", heading: "Size", cell: (row) => byteSize(row.size) },
								{
									key: "saved",
									heading: "Saved",
									style: styles.saved,
									cell: (row) => savedAt(row.created_at),
								},
							],
						}),
				files?.more._tag === "Failed" ? errorNotice(files.more.error, Message.More()) : null,
				files === undefined || files.more._tag === "End" || files.more._tag === "Failed"
					? null
					: Button(h, { variant: "outline", size: "sm" })
							.disabled(files.more._tag === "Loading")
							.on("click", Message.More())
							.children("Load more Files"),
			)
			const panel =
				id === undefined
					? null
					: h.section
							.key(id)
							.attrs({ "aria-label": "File details", ...sx(styles.stack, styles.panel) })
							.on(
								"keydown",
								({ key, composing }) =>
									key === "Escape" && !composing && confirming === undefined
										? Message.Close({ id })
										: undefined,
								{ preventDefault: true },
							)
							.children(
								h.div.attrs(sx(styles.row, styles.panelHeader)).children(
									h.h2
										.attrs({ tabindex: "-1", ...sx(styles.name) })
										.onMount(FocusDetails())
										.children(file?.filename ?? "File details"),
									h.div.attrs(sx(styles.row)).children(
										routeLink(h, libraryHref(h.props), Message.Close({ id }))
											.ref(CloseDetails)
											.attrs(sx(ui.link))
											.children("Close details"),
										file === undefined || fileError !== undefined || confirming !== undefined
											? null
											: Button(h, { size: "sm", variant: "ghost" })
													.ref(DeleteTrigger)
													.disabled(deletion?.pending === true)
													.on("click", Message.AskDelete({ id, filename: file.filename }))
													.children("Delete"),
									),
								),
								confirming === undefined
									? null
									: FileDeleteReview(h, {
											props: {
												filename: confirming.filename,
												pending: confirming.pending,
												problem: deleteProblem,
												signedOut: confirming.issue?.signedOut === true,
											},
											onEmit: {
												Confirm: () => Message.Delete({ id }),
												Cancel: () => Message.CancelDelete({ id }),
											},
										}),
								fileError !== undefined
									? fileError.unavailable
										? Callout(h, "error", ["This File is no longer available."])
										: errorNotice(fileError, Message.RetryFile({ id }))
									: file === undefined
										? readFile === undefined
											? h.p.attr("role", "status").children("Loading File…")
											: Callout(h, "error", ["Choose a file from this session."])
										: [
												confirming !== undefined
													? null
													: h.div.attrs(sx(styles.row)).children(
															actionLink(
																h,
																openSession,
																Message.Go({ href: openSession }),
																"default",
															).children("Use in new session"),
															actionLink(
																h,
																openAutomation,
																Message.Go({ href: openAutomation }),
																"outline",
															).children("Use in new automation"),
															actionLink(
																h,
																createArtifact,
																Message.Go({ href: createArtifact }),
																"outline",
															).children("Create artifact"),
															Button(h, { size: "sm", variant: "outline" })
																.disabled(currentDownload?.pending === true)
																.on("click", Message.Download({ id, filename: file.filename }))
																.children(
																	currentDownload?.pending === true
																		? "Checking download…"
																		: "Download",
																),
														),
												currentDownload?.issue ? downloadProblem(h, currentDownload.issue) : null,
												DescriptionList(h, [
													...Description(h, "File ID", [
														h.div
															.attrs(sx(styles.row))
															.children(
																h.span
																	.attrs({ title: file.id, ...sx(ui.codeMuted) })
																	.children(shortId(file.id)),
																CopyFileId(h, { props: { label: "Copy file ID", value: file.id } }),
															),
													]),
													...Description(h, "Saved", [savedAt(file.created_at)]),
													...Description(h, "Size", [byteSize(file.size)]),
													...Description(
														h,
														"Source",
														source === undefined ? ["Upload"] : [link(source.href, source.label)],
													),
													...(file.expires_at !== null
														? Description(h, "Expires", [
																h.time
																	.attr("datetime", file.expires_at)
																	.children(new Date(file.expires_at).toLocaleString()),
															])
														: file.origin.type === "upload"
															? Description(h, "Retention", ["Until deleted"])
															: []),
												]),
												previewKind(file) === undefined
													? h.p.attrs(sx(ui.caption)).children("Download this file to open it.")
													: previewError
														? errorNotice(
																previewError,
																Message.RetryPreview({
																	id,
																	content_type: file.content_type,
																	size: file.size,
																}),
															)
														: preview === undefined
															? h.p.attr("role", "status").children("Loading preview…")
															: preview.kind === "image"
																? h.img.attrs({
																		src: preview.source,
																		alt: file.filename,
																		...sx(styles.image),
																	})
																: preview.text === ""
																	? h.p.attrs(sx(ui.caption)).children("This file is empty.")
																	: h.div
																			.attrs(sx(styles.stack))
																			.children(
																				h.pre.attrs(sx(styles.preview)).children(preview.text),
																				preview.truncated
																					? h.p
																							.attrs(sx(ui.caption))
																							.children(
																								"Showing the first 64 KiB. Download to see the complete file.",
																							)
																					: null,
																			),
											],
							)
			return h.div.attrs(sx(styles.stack)).children(
				session === undefined
					? PageHeader(h, {
							title: "Files",
							description: "Uploads and files saved by sessions.",
							actions: [
								Button(h, { size: "sm", variant: uploadOpen ? "outline" : "default" })
									.attrs({
										"aria-controls": uploadPanelId,
										"aria-expanded": uploadOpen ? "true" : "false",
									})
									.disabled(uploadBlocked)
									.on("click", Message.ToggleUpload())
									.children(uploadOpen ? "Close upload" : "Upload file"),
							],
						})
					: PageHeader(h, {
							title: "Session files",
							breadcrumb: [link(origin?.href ?? "/files", origin?.label ?? "Files")],
							actions: [link(sessionPath(session, {}), "Open session")],
						}),
				session === undefined || uploadBlocked
					? h.section
							.attrs({
								id: uploadPanelId,
								"aria-label": "Upload file",
								hidden: uploadOpen ? undefined : "",
								...sx(styles.upload),
							})
							.children(
								uploadOpen
									? WorkspaceFileUpload(h, {
											props: { mode: "library" },
											onEmit: {
												Uploaded: Message.Uploaded,
												Blocked: Message.UploadBlocked,
												SignInRequired: () => undefined,
											},
										})
									: null,
							)
					: null,
				h.form
					.attrs({ role: "search", ...sx(styles.row, styles.searchBar) })
					.on("submit", Message.Search())
					.children(
						Field(
							h,
							{ id: "file-library-search", label: "Filename", style: styles.search },
							(attrs) => [
								Input(h)
									.ref(SearchInput)
									.attrs({
										...attrs,
										maxlength: String(MAX_FILE_NAME_LENGTH),
										type: "search",
									})
									.value(draft ?? filename)
									.on("input", ({ value }) => Message.Change({ draft: value })),
							],
						),
						Button(h, { type: "submit", variant: "outline" }).children("Search"),
						filename === ""
							? null
							: Button(h, { variant: "ghost" })
									.attr("aria-label", "Clear File search")
									.on("click", Message.Clear())
									.children("Clear"),
					),
				deleted === null
					? null
					: h.p.attrs({ role: "status", ...sx(ui.hint) }).children(`Deleted ${deleted.filename}.`),
				h.div.attrs(sx(id !== undefined && styles.columns)).children(panel, list),
			)
		},
	})
	.pipe(
		Component.provide([
			ListSavedFiles.layer,
			ReloadSavedFiles.layer,
			ReadFile.layer,
			ReadPreview.layer,
			RefreshFile.layer,
			RefreshPreview.layer,
			DeleteSavedFile.layer,
			DownloadSavedFile.layer,
			Navigate.browser,
		]),
	)
