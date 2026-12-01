import { DataTable } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { byteSize, downloadUrl, fileView, previewable } from "../artifact-view.ts"
import { styles } from "../artifact-styles.ts"
import {
	Artifact,
	ArtifactFile,
	ArtifactVersionKey,
	GetArtifactFile,
	GetArtifactVersion,
} from "../effect-ui/ArtifactData.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { DashboardRoute } from "../effect-ui/routes.ts"
import { valueOf, errorOf } from "../effect-ui/query-result.ts"

export const artifactPath = (id: string, version?: number, path?: string) =>
	hrefWith(`/artifacts/${encodeURIComponent(id)}`, { version, path })

const patchArtifactSearch = (id: string, version: number | undefined, path: string | undefined) =>
	Router.patchSearch(
		DashboardRoute,
		DashboardRoute.make({ _tag: "ArtifactDetail", params: { id }, search: {} }),
		{ version: version?.toString(), path },
		{ history: "push" },
	).pipe(Command.asNoop)

const FileProps = Schema.Struct({ ...ArtifactVersionKey.fields, file: ArtifactFile })

const PreviewMessage = UiSchema.TaggedEnum({ CheckedSession: { signedOut: Schema.Boolean } })
const PreviewEvents = UiSchema.TaggedEnum({ Unauthorized: {} })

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
				PreviewMessage.CheckedSession({ signedOut: errorOf(result)?.signedOut === true }),
		},
	},
})
	.make({
		init: () => null,
		update: {
			CheckedSession: ($, { signedOut }) =>
				signedOut ? $.emit(PreviewEvents.Unauthorized()) : $.model,
		},
		view: (h) => {
			const { id, version, file } = h.props
			const content = valueOf(h.queries.file)
			const error = errorOf(h.queries.file)
			const view = content === undefined ? undefined : fileView(content)
			return h.div.attrs(sx(styles.stack)).children(
				h.div.attrs(sx(styles.fileHeader)).children(
					h.h3.attrs(sx(styles.heading)).children(file.path),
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
						: view.kind === "text"
							? h.pre.attrs(sx(styles.preview)).children(view.text)
							: view.kind === "image"
								? h.img.attrs({ src: view.src, alt: file.path, ...sx(styles.image) })
								: Callout(h, "info", [
										`Binary file, ${byteSize(file.size)}. Create a viewing link to open it in a browser.`,
									]),
			)
		},
	})
	.pipe(Component.provide(GetArtifactFile.layer))

const ArtifactFilesProps = Schema.Struct({
	artifact: Artifact,
	version: Schema.optionalKey(Schema.Finite),
	path: Schema.optionalKey(Schema.String),
})
const FilesEvents = UiSchema.TaggedEnum({ Unauthorized: { returnTo: Schema.String } })
const Message = UiSchema.TaggedEnum({
	ChangedVersion: { value: Schema.String },
	Go: {},
	Latest: {},
	ClickedFile: { path: Schema.String },
	CheckedSession: { signedOut: Schema.Boolean },
})
type Message = typeof Message.Type

export const ArtifactFiles = Html.component({
	name: "ArtifactFiles",
	props: ArtifactFilesProps,
	model: Schema.Struct({ draft: Schema.NullOr(Schema.String) }),
	message: Message,
	events: FilesEvents,
	restore: false,
	queries: {
		history: {
			query: GetArtifactVersion,
			args: ({ props: { artifact, version } }) =>
				version === undefined || version === artifact.version
					? undefined
					: { id: artifact.id, version },
			dropPrevious: true,
			onChange: (result) =>
				Message.CheckedSession({ signedOut: errorOf(result)?.signedOut === true }),
		},
	},
})
	.make({
		init: () => ({ draft: null }),
		update: {
			ChangedVersion: ($, { value }) => $.evolve({ draft: value }),
			Go: ($) => {
				const { artifact, path, version } = $.props
				const selected = Number($.model.draft ?? version ?? artifact.version)
				return !Number.isSafeInteger(selected) || selected < 1 || selected > artifact.version
					? $.model
					: $.evolve({ draft: null }).run(patchArtifactSearch(artifact.id, selected, path))
			},
			Latest: ($) =>
				$.evolve({ draft: null }).run(
					patchArtifactSearch($.props.artifact.id, undefined, $.props.path),
				),
			ClickedFile: ($, { path }) =>
				$.run(patchArtifactSearch($.props.artifact.id, $.props.version, path)),
			CheckedSession: ($, { signedOut }) =>
				signedOut
					? $.emit(
							FilesEvents.Unauthorized({
								returnTo: artifactPath($.props.artifact.id, $.props.version, $.props.path),
							}),
						)
					: $.model,
		},
		view: (h, { draft }) => {
			const { artifact, path, version: pinned } = h.props
			const version = pinned ?? artifact.version
			const files =
				version === artifact.version ? artifact.files : valueOf(h.queries.history)?.files
			const error = errorOf(h.queries.history)
			const selected = files?.find((file) => file.path === path)
			return h.section.attrs(sx(styles.section)).children(
				h.div.attrs(sx(styles.toolbar)).children(
					h.h2.attrs(sx(ui.label)).children("Files"),
					h.form
						.attrs(sx(styles.form))
						.on("submit", Message.Go())
						.children(
							Field(
								h,
								{ id: "artifact-version", label: "Version", style: styles.field },
								(attrs) => [
									Input(h)
										.attrs({
											...attrs,
											type: "number",
											inputmode: "numeric",
											name: "version",
											min: "1",
											max: String(artifact.version),
											required: "",
										})
										.value(draft ?? String(version))
										.on("input", ({ value }) => Message.ChangedVersion({ value })),
								],
							),
							Button(h, { type: "submit", variant: "outline" }).children("Go"),
							actionLink<Message>(
								h,
								artifactPath(artifact.id, undefined, path),
								Message.Latest(),
								"outline",
							).children(`Latest (v${artifact.version})`),
						),
				),
				files === undefined
					? error !== undefined
						? Callout(h, "error", [error.signedOut ? "Sign in to continue." : error.message])
						: h.p.attrs({ role: "status", ...sx(ui.controlHint) }).children("Loading…")
					: [
							DataTable(h, {
								rows: files,
								rowKey: (file) => file.path,
								empty: "This version has no files.",
								columns: [
									{
										key: "path",
										heading: "Path",
										cell: (file) =>
											routeLink<Message>(
												h,
												artifactPath(artifact.id, pinned, file.path),
												Message.ClickedFile({ path: file.path }),
											)
												.attrs({
													"aria-current": file.path === path ? "true" : undefined,
													...sx(styles.detailsLink, file.path === path && styles.selectedFile),
												})
												.children(file.path),
									},
									{
										key: "type",
										heading: "Type",
										style: ui.codeMuted,
										cell: (file) => file.content_type,
									},
									{
										key: "size",
										heading: "Size",
										style: ui.muted,
										cell: (file) => byteSize(file.size),
									},
								],
							}),
							path === undefined
								? null
								: selected === undefined
									? Callout(h, "info", [
											`v${version} has no file at `,
											h.span.attrs(sx(ui.code)).children(path),
											".",
										])
									: Preview(h, {
											key: JSON.stringify([version, path]),
											props: { id: artifact.id, version, file: selected },
											onEmit: { Unauthorized: () => Message.CheckedSession({ signedOut: true }) },
										}),
						],
			)
		},
	})
	.pipe(Component.provide([GetArtifactVersion.layer, Router.PatchSearch.layer]))
