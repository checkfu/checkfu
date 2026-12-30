import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, screen, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Router, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { byteSize, downloadUrl, fileView, previewable } from "../artifact-view.ts"
import { styles } from "../artifact-styles.ts"
import {
	Artifact,
	ArtifactFile,
	ArtifactFileKey,
	ArtifactVersionKey,
	GetArtifactFile,
	GetArtifactVersion,
} from "../effect-ui/ArtifactData.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { AfterSave } from "../effect-ui/DraftGuard.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { artifactPath } from "../effect-ui/Navigation.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import { valueOf, errorOf } from "../effect-ui/query-result.ts"

const filesStyles = stylex.create({
	browser: {
		display: "grid",
		gridTemplateColumns: {
			default: "minmax(0, 1fr)",
			[screen.md]: "minmax(0, 2fr) minmax(0, 3fr)",
		},
		alignItems: "start",
		gap: space.lg,
	},
	pane: {
		display: "grid",
		gridTemplateColumns: "minmax(0, 1fr)",
		minWidth: 0,
		gap: space.sm,
	},
	filter: { width: "100%", minWidth: 0 },
	list: {
		maxHeight: { default: "14rem", [screen.md]: "24rem" },
		overflowY: "auto",
		overscrollBehavior: "contain",
		listStyle: "none",
		margin: 0,
		padding: space.xs,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		borderRadius: radius.lg,
	},
	entry: {
		display: "grid",
		gridTemplateColumns: "minmax(0, 1fr) auto",
		alignItems: "start",
		gap: space.sm,
		padding: space.sm,
		borderRadius: radius.md,
		fontSize: font.xs,
		backgroundColor: { default: null, ":hover": color.muted },
	},
	link: {
		color: color.foreground,
		textDecorationLine: { default: "none", ":hover": "underline" },
	},
	active: {
		backgroundColor: color.muted,
		fontWeight: 600,
	},
	path: {
		fontFamily: font.mono,
		overflowWrap: "anywhere",
	},
	empty: { padding: space.md },
})

const patchArtifactSearch = (id: string, version: number | undefined, path: string | undefined) =>
	Router.patchSearch(
		DashboardRoute,
		DashboardRoute.make({ _tag: "ArtifactDetail", params: { id }, search: {} }),
		{ version: version?.toString(), path },
		{ history: "push" },
	).pipe(Command.asNoop)

const FileLocation = Schema.Struct({ version: Schema.Finite, path: Schema.String })
const FileProps = Schema.Struct({
	...ArtifactVersionKey.fields,
	file: ArtifactFile,
	focus: Schema.Boolean,
})

const ArtifactSkill = Component.lazy("ArtifactSkill", () =>
	import("./ArtifactSkill.ts").then((module) => module.ArtifactSkill),
)
const ArtifactVersionHistory = Component.lazy("ArtifactVersionHistory", () =>
	import("./ArtifactVersionHistory.ts").then(
		({ ArtifactVersionHistory }) => ArtifactVersionHistory,
	),
)
const ArtifactVersionEditor = Component.lazy("ArtifactVersionEditor", () =>
	import("./ArtifactVersionEditor.ts").then((module) => module.ArtifactVersionEditor),
)
const PreviewMessage = UiSchema.TaggedEnum({
	CheckedSession: { signedOut: Schema.Boolean },
	Focused: {},
})
const PreviewEvents = UiSchema.TaggedEnum({
	Unauthorized: ArtifactFileKey.fields,
	Focused: FileLocation.fields,
})

class RefreshPreview extends Command.Service<RefreshPreview>()("dashboard/RefreshArtifactPreview", {
	args: ArtifactFileKey,
	invalidates: (args) => [GetArtifactFile.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Preview = Html.component({
	name: "ArtifactFilePreview",
	message: PreviewMessage,
	events: PreviewEvents,
	props: FileProps,
	model: Schema.Null,
	restore: false,
	queries: {
		file: {
			query: GetArtifactFile,
			args: ({ props: { id, version, file } }) =>
				previewable(file) ? { id, version, path: file.path } : undefined,
			dropPrevious: true,
			onChange: (result) =>
				PreviewMessage.CheckedSession({
					signedOut: !result.waiting && errorOf(result)?.signedOut === true,
				}),
		},
	},
})
	.make({
		init: () => null,
		update: {
			Focused: ($) => {
				const { file, focus, version } = $.props
				return focus ? $.emit(PreviewEvents.Focused({ version, path: file.path })) : $.model
			},
			CheckedSession: ($, { signedOut }) => {
				const { id, version, file } = $.props
				return signedOut
					? $.emit(PreviewEvents.Unauthorized({ id, version, path: file.path }))
					: $.model
			},
		},
		view: (h) => {
			const { id, version, file, focus } = h.props
			const content = valueOf(h.queries.file)
			const error = errorOf(h.queries.file)
			const view = content === undefined ? undefined : fileView(content)
			return h.div.attrs(sx(styles.stack)).children(
				h.div.attrs(sx(styles.fileHeader)).children(
					h.h3
						.attrs({ tabindex: "-1", ...sx(styles.heading) })
						.onMount(FocusOnMount({ enabled: focus }))
						.on("focus", PreviewMessage.Focused())
						.children(file.path),
					h.span.attrs(sx(styles.description)).children(
						`${file.content_type} · ${byteSize(file.size)}`,
						h.a
							.attrs({
								href: downloadUrl(id, version, file.path),
								download: file.path.slice(file.path.lastIndexOf("/") + 1),
								...sx(styles.downloadLink),
							})
							.children("Download"),
					),
				),
				!previewable(file)
					? Callout(h, "info", [
							`Too large to preview here, ${byteSize(file.size)}. Download it instead.`,
						])
					: view === undefined
						? error !== undefined
							? Callout(h, "error", [error.signedOut ? "Sign in to continue." : error.message])
							: h.p.attrs({ role: "status", ...sx(ui.controlHint) }).children("Loading…")
						: file.size === 0
							? h.p.attrs(sx(ui.controlHint)).children("This file is empty.")
							: view.kind === "text"
								? h.pre.attrs(sx(styles.preview)).children(view.text)
								: view.kind === "image"
									? h.img.attrs({ src: view.src, alt: file.path, ...sx(styles.image) })
									: Callout(h, "info", [
											`Binary file, ${byteSize(file.size)}. Download it instead.`,
										]),
			)
		},
	})
	.pipe(Component.provide(GetArtifactFile.layer))

const ArtifactFilesProps = Schema.Struct({
	artifact: Artifact,
	writable: Schema.Boolean,
	version: Schema.optionalKey(Schema.Finite),
	path: Schema.optionalKey(Schema.String),
	from: Schema.optionalKey(Schema.String),
})
const FilesEvents = UiSchema.TaggedEnum({ Unauthorized: { returnTo: Schema.String } })
const Message = UiSchema.TaggedEnum({
	ChangedVersion: { value: Schema.String },
	ChangedSearch: { text: Schema.String },
	Go: {},
	SelectVersion: {
		version: Schema.optionalKey(Schema.Finite),
		keepFocus: Schema.optionalKey(Schema.Boolean),
	},
	ShowVersionHistory: { open: Schema.Boolean },
	ClickedFile: { path: Schema.String },
	NewVersion: {},
	ClosedVersion: {},
	ReloadLatest: {},
	SavedVersion: FileLocation.fields,
	PreviewFocused: FileLocation.fields,
	CheckedSession: { signedOut: Schema.Boolean },
	PreviewUnauthorized: ArtifactFileKey.fields,
	ReadAuthenticated: {},
})
type Message = typeof Message.Type

const VersionDraft = Schema.Struct({ base: Schema.NullOr(Schema.Finite), value: Schema.String })
const VersionInput = Html.ref("ArtifactFiles.version", "input")
const NewVersionButton = Html.ref("ArtifactFiles.newVersion", "button")
const SelectedFile = Html.ref("ArtifactFiles.selectedFile", "a")
const versionInput = (
	{ artifact, version }: typeof ArtifactFilesProps.Type,
	draft: typeof VersionDraft.Type | null,
) => (draft?.base === (version ?? null) ? draft.value : String(version ?? artifact.version))
const pathKey = (path: string) => path.normalize().toUpperCase()

export const ArtifactFiles = Html.component({
	name: "ArtifactFiles",
	props: ArtifactFilesProps,
	model: Schema.Struct({
		draft: Schema.NullOr(VersionDraft),
		search: Schema.String,
		editing: Schema.Boolean,
		versionHistory: Schema.Boolean,
		readSignIn: Schema.NullOr(Schema.Union([ArtifactFileKey, Schema.Literal("version")])),
		focusSavedFile: Schema.NullOr(FileLocation),
	}),
	message: Message,
	events: FilesEvents,
	restore: false,
	queries: {
		history: {
			query: GetArtifactVersion,
			args: ({ model, props: { artifact, version } }) =>
				model.readSignIn === "version" || version === undefined || version === artifact.version
					? undefined
					: { id: artifact.id, version },
			dropPrevious: true,
			onChange: (result) =>
				Message.CheckedSession({
					signedOut: !result.waiting && errorOf(result)?.signedOut === true,
				}),
		},
	},
})
	.make({
		init: () => ({
			draft: null,
			search: "",
			editing: false,
			versionHistory: false,
			readSignIn: null,
			focusSavedFile: null,
		}),
		update: {
			ChangedVersion: ($, { value }) =>
				$.evolve({ draft: { base: $.props.version ?? null, value } }),
			ChangedSearch: ($, { text }) => $.evolve({ search: text }),
			Go: ($) => {
				const { artifact, path } = $.props
				const selected = Number(versionInput($.props, $.model.draft))
				return !Number.isSafeInteger(selected) || selected < 1 || selected > artifact.version
					? $.model
					: $.evolve({ draft: null }).run(patchArtifactSearch(artifact.id, selected, path))
			},
			SelectVersion: ($, { version, keepFocus }) => {
				const { artifact, path } = $.props
				const selected = $.evolve({ draft: null }).run(
					patchArtifactSearch(artifact.id, version, path),
				)
				return !keepFocus && (version === 1 || version === artifact.version)
					? selected.run(HtmlCommand.focus(VersionInput, () => Component.noop))
					: selected
			},
			ShowVersionHistory: ($, { open }) => $.evolve({ versionHistory: open }),
			ClickedFile: ($, { path }) =>
				$.run(patchArtifactSearch($.props.artifact.id, $.props.version, path)),
			NewVersion: ($) => ($.props.writable ? $.evolve({ editing: true }) : $.model),
			ClosedVersion: ($) =>
				$.evolve({ editing: false, readSignIn: null }).run(
					HtmlCommand.focus(NewVersionButton, () => Component.noop),
				),
			ReloadLatest: ($) =>
				$.evolve({ editing: false, draft: null, readSignIn: null }).run(
					patchArtifactSearch($.props.artifact.id, undefined, $.props.path),
				),
			SavedVersion: ($, { version, path }) =>
				$.evolve({
					editing: false,
					draft: null,
					search: "",
					readSignIn: null,
					focusSavedFile: { version, path },
				}).run(
					AfterSave.make({ key: $.props.artifact.id }),
					patchArtifactSearch($.props.artifact.id, version, path),
				),
			PreviewFocused: ($, { version, path }) =>
				$.model.focusSavedFile?.version === version && $.model.focusSavedFile.path === path
					? $.evolve({ focusSavedFile: null })
					: $.model,
			CheckedSession: ($, { signedOut }) =>
				signedOut
					? $.model.editing
						? $.evolve({ readSignIn: "version" })
						: $.emit(
								FilesEvents.Unauthorized({
									returnTo: artifactPath(
										$.props.artifact.id,
										$.props.version,
										$.props.path,
										$.props.from,
									),
								}),
							)
					: $.model,
			PreviewUnauthorized: ($, { id, version, path }) => {
				const current = $.props.version ?? $.props.artifact.version
				if (id !== $.props.artifact.id || version !== current || path !== $.props.path) {
					return $.model
				}
				return $.model.editing
					? $.evolve({ readSignIn: { id, version, path } })
					: $.emit(
							FilesEvents.Unauthorized({
								returnTo: artifactPath(id, $.props.version, path, $.props.from),
							}),
						)
			},
			ReadAuthenticated: ($) => {
				const { readSignIn } = $.model
				if (readSignIn === "version") {
					return $.evolve({ readSignIn: null }).run(
						HtmlCommand.focus(VersionInput, () => Component.noop),
					)
				}
				return readSignIn === null
					? $.model
					: $.evolve({ readSignIn: null })
							.run(RefreshPreview.make(readSignIn))
							.run(HtmlCommand.focus(SelectedFile, () => Component.noop))
			},
		},
		view: (h, { draft, search, editing, versionHistory, readSignIn, focusSavedFile }) => {
			const { artifact, path, version: pinned, from } = h.props
			const version = pinned ?? artifact.version
			const viewed = version === artifact.version ? artifact : valueOf(h.queries.history)
			const files = viewed?.files
			const error = errorOf(h.queries.history)
			const selected = files?.find((file) => file.path === path)
			const needle = pathKey(search.trim())
			const matching = (files ?? []).filter(
				(file) => needle === "" || pathKey(file.path).includes(needle),
			)
			const versionLink = (selected: number, label: string) =>
				actionLink<Message>(
					h,
					artifactPath(artifact.id, selected, path, from),
					Message.SelectVersion({ version: selected }),
					"outline",
				).children(label)
			return h.section.attrs(sx(styles.section)).children(
				h.div.attrs(sx(styles.toolbar)).children(
					h.div.children(
						h.h2.attrs(sx(ui.label)).children("Files"),
						viewed === undefined
							? null
							: h.p
									.attrs({ role: "status", ...sx(ui.hint) })
									.children(
										`Viewing v${version} · ${viewed.file_count} ${viewed.file_count === 1 ? "file" : "files"} · ${byteSize(viewed.total_bytes)}`,
									),
					),
					h.form
						.attrs(sx(styles.form))
						.on("submit", Message.Go())
						.children(
							Field(
								h,
								{ id: "artifact-version", label: "Version", style: styles.field },
								(attrs) => [
									Input(h)
										.ref(VersionInput)
										.attrs({
											...attrs,
											type: "number",
											inputmode: "numeric",
											name: "version",
											min: "1",
											max: String(artifact.version),
											required: "",
										})
										.value(versionInput(h.props, draft))
										.on("input", ({ value }) => Message.ChangedVersion({ value })),
								],
							),
							Button(h, { type: "submit", variant: "outline" }).children("Go"),
						),
				),
				h.nav.attrs({ "aria-label": "Artifact versions", ...sx(styles.form) }).children(
					version > 1 && version <= artifact.version
						? versionLink(version - 1, `Previous (v${version - 1})`)
						: null,
					version < artifact.version ? versionLink(version + 1, `Next (v${version + 1})`) : null,
					actionLink<Message>(
						h,
						artifactPath(artifact.id, undefined, path, from),
						Message.SelectVersion({}),
						"outline",
					)
						.attr("aria-current", pinned === undefined ? "true" : undefined)
						.children(`Follow latest (v${artifact.version})`),
					!h.props.writable || editing || version !== artifact.version
						? null
						: Button(h, { size: "sm" })
								.ref(NewVersionButton)
								.on("click", Message.NewVersion())
								.children("New version"),
				),
				editing
					? null
					: h.details
							.attrs({ id: "artifact-version-history", open: versionHistory ? "" : undefined })
							.on("toggle", ({ open }) => Message.ShowVersionHistory({ open }))
							.children(
								h.summary.attrs(sx(ui.label)).children("Version history"),
								versionHistory && readSignIn !== "version"
									? ArtifactVersionHistory(h, {
											key: String(artifact.version),
											props: {
												id: artifact.id,
												selected: version,
												...(path === undefined ? {} : { path }),
												...(from === undefined ? {} : { from }),
											},
											onEmit: {
												Selected: ({ version }) =>
													Message.SelectVersion({ version, keepFocus: true }),
												Unauthorized: () => Message.CheckedSession({ signedOut: true }),
											},
											fallback: (result) =>
												h.p
													.attr("role", "status")
													.children(
														result._tag === "Failure"
															? "Could not load history."
															: "Loading versions…",
													),
										})
									: null,
							),
				readSignIn !== "version" && files?.some(({ path }) => path === "SKILL.md") === true
					? ArtifactSkill(h, {
							key: String(version),
							props: { id: artifact.id, version },
							onEmit: { Unauthorized: () => Message.CheckedSession({ signedOut: true }) },
						})
					: null,
				editing
					? ArtifactVersionEditor(h, {
							props: {
								artifact,
								viewedVersion: version,
								writable: h.props.writable,
								readSignIn: readSignIn !== null,
								...(selected === undefined ? {} : { path: selected.path }),
							},
							onEmit: {
								Closed: () => Message.ClosedVersion(),
								Reloaded: () => Message.ReloadLatest(),
								Saved: Message.SavedVersion,
								ReadAuthenticated: () => Message.ReadAuthenticated(),
							},
						})
					: null,
				editing && files !== undefined
					? h.h3.attrs(sx(ui.label)).children(`Saved files · v${version}`)
					: null,
				files === undefined
					? error !== undefined
						? Callout(h, "error", [error.signedOut ? "Sign in to continue." : error.message])
						: h.p.attrs({ role: "status", ...sx(ui.controlHint) }).children("Loading…")
					: h.div.attrs(sx(filesStyles.browser)).children(
							h.div.attrs(sx(filesStyles.pane)).children(
								files.length === 0
									? h.p.attrs(sx(ui.controlHint)).children("This version has no files.")
									: Input(h, { style: filesStyles.filter })
											.attrs({
												type: "search",
												"aria-label": "Filter files by path",
												placeholder: "Filter files by path",
											})
											.value(search)
											.on("input", ({ value }) => Message.ChangedSearch({ text: value })),
								files.length === 0
									? null
									: h.ul
											.attrs({ "aria-label": "Artifact file paths", ...sx(filesStyles.list) })
											.children(
												matching.length === 0
													? h.li
															.attrs({ role: "status", ...sx(ui.controlHint, filesStyles.empty) })
															.children("No files match this path.")
													: matching.map((file) => {
															const active = file.path === path
															const link = routeLink<Message>(
																h,
																artifactPath(artifact.id, pinned, file.path, from),
																Message.ClickedFile({ path: file.path }),
															)
															return h.li
																.key(file.path)
																.attrs(sx(filesStyles.entry, active && filesStyles.active))
																.children(
																	(active ? link.ref(SelectedFile) : link)
																		.attrs({
																			"aria-current": active ? "true" : undefined,
																			...sx(filesStyles.link, filesStyles.path),
																		})
																		.children(file.path),
																	h.span.attrs(sx(ui.muted)).children(byteSize(file.size)),
																)
														}),
											),
							),
							h.section.attrs({ "aria-label": "File preview", ...sx(filesStyles.pane) }).children(
								selected !== undefined
									? Preview(h, {
											key: JSON.stringify([version, selected.path]),
											props: {
												id: artifact.id,
												version,
												file: selected,
												focus:
													focusSavedFile?.version === version &&
													focusSavedFile.path === selected.path,
											},
											onEmit: {
												Unauthorized: Message.PreviewUnauthorized,
												Focused: Message.PreviewFocused,
											},
										})
									: path !== undefined
										? Callout(h, "info", [
												`v${version} has no file at `,
												h.span.attrs(sx(ui.code, filesStyles.path)).children(path),
												".",
											])
										: files.length === 0
											? null
											: h.p.attrs(sx(ui.controlHint)).children("Select a file to preview it."),
							),
						),
			)
		},
	})
	.pipe(
		Component.provide([
			AfterSave.layer,
			GetArtifactVersion.layer,
			RefreshPreview.layer,
			Router.PatchSearch.layer,
		]),
	)
