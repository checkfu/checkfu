import { isTransientHttpStatus } from "@checkfu/sdk/Errors"
import { MAX_ARTIFACT_FILES, MAX_ARTIFACT_PATH_LENGTH } from "@checkfu/sdk/Limits"
import { ARTIFACT_PATH } from "@checkfu/sdk/PathSegment"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import {
	ApiError,
	apiRequest,
	checkfu,
	errorMessage,
	isAcceptedReceipt,
	isSignedOut,
} from "../api.ts"
import { Artifact, ArtifactFile, GetArtifact, RefreshArtifact } from "../effect-ui/ArtifactData.ts"
import { CatalogChanged, CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { artifactPath } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { settled } from "../mutation-receipt.ts"
import { WorkspaceFileUpload } from "./WorkspaceFiles.ts"
import { WorkspaceSavedFiles } from "./WorkspaceSavedFiles.ts"

const styles = stylex.create({
	panel: {
		display: "grid",
		gap: space.lg,
		padding: space.lg,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
	},
	stack: { display: "grid", gap: space.sm, minWidth: 0 },
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.sm },
	list: { display: "grid", gap: space.xs, padding: 0, margin: 0, listStyle: "none" },
	path: { overflowWrap: "anywhere" },
})

const SignIn = Component.lazy("ArtifactVersionSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)

const Source = Schema.Struct({ id: Schema.String, filename: Schema.String })
const Edit = Schema.Struct({ path: Schema.String, source: Schema.NullOr(Source) })
const Base = Schema.Struct({ version: Artifact.fields.version, files: Schema.Array(ArtifactFile) })
const Saved = Schema.Struct({ version: Schema.Finite, path: Schema.String })
const Problem = Schema.Struct({
	kind: Schema.Literals(["conflict", "unknown", "sign-in", "invalid"]),
	accepted: Schema.Boolean,
	message: Schema.String,
})
const Message = UiSchema.TaggedEnum({
	Pick: { id: Schema.String },
	UploadBlocked: { blocked: Schema.Boolean },
	ChooseAnother: {},
	ChangePath: { path: Schema.String },
	Stage: {},
	Remove: { path: Schema.String },
	Undo: { path: Schema.String },
	Save: {},
	Authenticated: {},
	Cancel: {},
	Reload: {},
	Saved: Saved.fields,
	Failed: Problem.fields,
})
const Events = UiSchema.TaggedEnum({
	Saved: Saved.fields,
	Closed: {},
	Reloaded: {},
	PreviewAuthenticated: {},
})

class ReadSource extends Query.Service<ReadSource>()("dashboard/ArtifactVersionSource", {
	args: { id: Schema.String },
	success: Source,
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

const request = ({ version, files }: typeof Base.Type, edits: ReadonlyArray<typeof Edit.Type>) => {
	const changed = new Set(edits.map(({ path }) => path))
	return {
		version,
		files: [
			...files.flatMap(({ path, sha256, content_type }) =>
				changed.has(path) ? [] : [{ path, sha256, content_type }],
			),
			...edits.flatMap(({ path, source }) =>
				source === null ? [] : [{ path, file_id: source.id }],
			),
		],
	}
}

class SaveVersion extends Command.Service<SaveVersion>()("dashboard/SaveArtifactVersion", {
	args: { id: Schema.String, base: Base, edits: Schema.Array(Edit), check: Schema.Boolean },
	success: Saved,
	error: Problem,
	invalidates: ({ id }) => [GetArtifact.entry({ id }), CatalogChanged],
}) {
	static readonly layer = this.toLayer(({ id, base, edits, check }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const readVersion = (artifact_id: string) =>
					apiRequest("artifacts.versions.retrieve", {
						path: { artifact_id, version: base.version + 1 },
						signal,
					})
				const next = check
					? await readVersion(id)
					: await settled(
							readVersion,
							await apiRequest("artifacts.versions.create", {
								path: { artifact_id: id },
								body: request(base, edits),
								signal,
							}),
						)
				return {
					version: next.version,
					path: edits.find(({ source }) => source !== null)?.path ?? next.files[0]?.path ?? "",
				}
			},
			catch: (error): typeof Problem.Type => {
				const receipt = isAcceptedReceipt(error)
				const accepted = check || receipt
				const status = error instanceof ApiError ? error.status : 0
				const kind = isSignedOut(receipt ? error.cause : error)
					? "sign-in"
					: accepted || status === 0 || isTransientHttpStatus(status)
						? "unknown"
						: status === 409
							? "conflict"
							: "invalid"
				return { kind, accepted, message: errorMessage(error) }
			},
		}),
	)
}

const saveVersion = (
	id: string,
	{
		base,
		edits,
	}: { readonly base: typeof Base.Type; readonly edits: ReadonlyArray<typeof Edit.Type> },
	check: boolean,
) =>
	SaveVersion.make({ id, base, edits, check }).pipe(
		Command.match({ onSuccess: Message.Saved, onFailure: Message.Failed }),
	)

const samePath = (a: string, b: string) =>
	a.normalize().toUpperCase() === b.normalize().toUpperCase()
const stagedPath = (base: typeof Base.Type, path: string) =>
	base.files.find((file) => samePath(file.path, path))?.path ?? path
const validPath = (path: string) =>
	path.isWellFormed() &&
	Array.from(path).length <= MAX_ARTIFACT_PATH_LENGTH &&
	ARTIFACT_PATH.test(path)
const stageEdit = (edits: ReadonlyArray<typeof Edit.Type>, edit: typeof Edit.Type) => [
	...edits.filter(({ path }) => !samePath(path, edit.path)),
	edit,
]
const fits = (base: typeof Base.Type, edits: ReadonlyArray<typeof Edit.Type>) =>
	request(base, edits).files.length <= MAX_ARTIFACT_FILES

export const ArtifactVersionEditor = Html.component({
	name: "ArtifactVersionEditor",
	props: Schema.Struct({
		artifact: Artifact,
		path: Schema.optionalKey(Schema.String),
		viewedVersion: Schema.Finite,
		previewSignIn: Schema.Boolean,
	}),
	model: Schema.Struct({
		base: Base,
		source: Schema.NullOr(Schema.String),
		path: Schema.NullOr(Schema.String),
		edits: Schema.Array(Edit),
		picking: Schema.Boolean,
		uploadBlocked: Schema.Boolean,
		pending: Schema.Boolean,
		replay: Schema.Boolean,
		focusSave: Schema.Boolean,
		problem: Schema.NullOr(Problem),
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		source: {
			query: ReadSource,
			args: ({ model }) => (model.source === null ? undefined : { id: model.source }),
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => ({
			base: { version: props.artifact.version, files: props.artifact.files },
			source: null,
			path: props.path ?? null,
			edits: [],
			picking: true,
			uploadBlocked: false,
			pending: false,
			replay: false,
			focusSave: false,
			problem: null,
		}),
		update: {
			Pick: ($, { id }) => $.evolve({ source: id, uploadBlocked: false, problem: null }),
			UploadBlocked: ($, { blocked }) => $.evolve({ uploadBlocked: blocked }),
			ChooseAnother: ($) => $.evolve({ source: null, path: null, picking: true, focusSave: false }),
			ChangePath: ($, { path }) => $.evolve({ path }),
			Stage: ($) => {
				const { base, edits, path } = $.model
				const source = valueOf($.queries.source)
				if (source === undefined || source.id !== $.model.source) {
					return $.model
				}
				const destination = stagedPath(base, (path ?? source.filename).trim())
				const next = stageEdit(edits, { path: destination, source })
				return validPath(destination) && fits(base, next)
					? $.evolve({ edits: next, source: null, path: null, picking: false, problem: null })
					: $.model
			},
			Remove: ($, { path }) => {
				const { base, edits, pending, replay, problem } = $.model
				return pending ||
					replay ||
					problem?.kind === "conflict" ||
					$.props.viewedVersion !== base.version ||
					!base.files.some((file) => file.path === path)
					? $.model
					: $.evolve({ edits: stageEdit(edits, { path, source: null }) })
			},
			Undo: ($, { path }) =>
				$.evolve({ edits: $.model.edits.filter((edit) => edit.path !== path) }),
			Save: ($) =>
				$.model.pending ||
				$.props.previewSignIn ||
				$.model.source !== null ||
				$.model.uploadBlocked ||
				$.model.edits.length === 0 ||
				request($.model.base, $.model.edits).files.length === 0 ||
				$.model.problem?.kind === "conflict" ||
				$.model.problem?.kind === "sign-in"
					? $.model
					: $.evolve({ pending: true, focusSave: false }).run(
							saveVersion($.props.artifact.id, $.model, $.model.problem?.accepted === true),
						),
			Authenticated: ($) => {
				const { problem } = $.model
				if (problem?.kind !== "sign-in") {
					return $.props.previewSignIn ? $.emit(Events.PreviewAuthenticated()) : $.model
				}
				const resumed = problem.accepted
					? $.evolve({ pending: true, problem: { ...problem, kind: "unknown" } }).run(
							saveVersion($.props.artifact.id, $.model, true),
						)
					: $.evolve({ problem: null, focusSave: true })
				return $.props.previewSignIn ? resumed.emit(Events.PreviewAuthenticated()) : resumed
			},
			Saved: ($, { version, path }) => $.emit(Events.Saved({ version, path })),
			Failed: ($, { kind, accepted, message }) =>
				$.evolve({
					pending: false,
					replay: accepted || kind === "unknown" || (kind === "sign-in" && $.model.replay),
					problem: { kind, accepted, message },
				}),
			Cancel: ($) => ($.model.pending ? $.model : $.emit(Events.Closed())),
			Reload: ($) =>
				$.run(RefreshArtifact.make({ id: $.props.artifact.id })).emit(Events.Reloaded()),
		},
		view: (h, model) => {
			const { base, edits, pending, replay, problem } = model
			const { previewSignIn } = h.props
			const savingSignIn = problem?.kind === "sign-in"
			const signIn =
				savingSignIn || previewSignIn
					? SignIn(h, {
							props: {
								embedded: true,
								idPrefix: "artifact-version-sign-in",
								description: savingSignIn
									? problem.accepted
										? "Your version was accepted. Sign in to check the save."
										: "Your version draft is still here. Sign in to continue."
									: "Your version draft is still here. Sign in to reopen the file preview.",
							},
							onEmit: { Authenticated: () => Message.Authenticated() },
							fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
						})
					: null
			const checking = problem?.accepted === true
			const next = base.version + 1
			const source = valueOf(h.queries.source)
			const sourceError = errorOf(h.queries.source)
			const path = (model.path ?? source?.filename ?? "").trim()
			const destination = stagedPath(base, path)
			const replacing = base.files.some((file) => file.path === destination)
			const selected =
				h.props.viewedVersion === base.version
					? base.files.find((file) => file.path === h.props.path)
					: undefined
			const removing =
				selected !== undefined &&
				edits.some(({ path, source }) => path === selected.path && source === null)
			const empty = request(base, edits).files.length === 0
			const canStage =
				source !== undefined &&
				path !== "" &&
				validPath(path) &&
				fits(base, stageEdit(edits, { path: destination, source }))
			const editing = !pending && !replay && problem?.kind !== "conflict"
			const latestPublished = h.props.artifact.publication?.version === null
			const form = h.section
				.attrs({ "aria-labelledby": "new-artifact-version", ...sx(styles.panel) })
				.children(
					h.div.attrs(sx(styles.stack)).children(
						h.h3
							.attrs({ id: "new-artifact-version", tabindex: "-1", ...sx(ui.label) })
							.onMount(FocusOnMount({ enabled: !model.focusSave }))
							.children(`New version from v${base.version}`),
						latestPublished
							? Callout(h, "info", [
									`The published address follows the latest version and will serve v${next} after saving.`,
								])
							: null,
					),
					edits.length === 0
						? null
						: h.ul.attrs({ "aria-label": "Draft changes", ...sx(styles.list) }).children(
								edits.map(({ path, source }) =>
									h.li
										.key(path)
										.attrs(sx(styles.row))
										.children(
											h.span.attrs(sx(ui.code, styles.path)).children(path),
											h.span
												.attrs(sx(ui.hint, styles.path))
												.children(
													source === null
														? "Removed"
														: base.files.some((file) => file.path === path)
															? "Replacement"
															: "Added",
													source === null || source.filename === path
														? null
														: ` · ${source.filename}`,
												),
											Button(h, { size: "sm", variant: "ghost" })
												.attr("aria-label", `Undo change to ${path}`)
												.disabled(!editing)
												.on("click", Message.Undo({ path }))
												.children("Undo"),
										),
								),
							),
					!editing || h.props.viewedVersion !== base.version
						? null
						: selected === undefined
							? h.p
									.attrs(sx(ui.controlHint))
									.children("Select a saved file below to remove it from this version.")
							: h.div.attrs(sx(styles.row)).children(
									h.span.attrs(sx(ui.code, styles.path)).children(selected.path),
									Button(h, { size: "sm", variant: "outline" })
										.attr(
											"aria-label",
											removing
												? `Keep ${selected.path} in v${next}`
												: `Remove ${selected.path} from v${next}`,
										)
										.on(
											"click",
											removing
												? Message.Undo({ path: selected.path })
												: Message.Remove({ path: selected.path }),
										)
										.children(removing ? "Keep in version" : "Remove from version"),
								),
					!editing
						? null
						: !model.picking
							? Button(h, { size: "sm", variant: "outline" })
									.onMount(FocusOnMount({ enabled: !model.focusSave }))
									.on("click", Message.ChooseAnother())
									.children("Choose another file")
							: model.source === null
								? h.div.attrs(sx(styles.stack)).children(
										WorkspaceFileUpload(h, {
											props: { mode: "upload" },
											onEmit: {
												Uploaded: Message.Pick,
												Blocked: Message.UploadBlocked,
												SignInRequired: () => undefined,
											},
										}),
										model.uploadBlocked
											? null
											: WorkspaceSavedFiles(h, {
													props: { excluded: [] },
													onEmit: { Picked: Message.Pick },
												}),
									)
								: h.div.attrs(sx(styles.stack)).children(
										source === undefined
											? sourceError === undefined
												? h.p.attr("role", "status").children("Loading File…")
												: Callout(h, "error", [sourceError.message])
											: [
													h.p
														.attrs(sx(ui.hint, styles.path))
														.children(`Selected File · ${source.filename}`),
													Field(
														h,
														{ id: "artifact-draft-file-path", label: "Path in version" },
														(attrs) => [
															Input(h)
																.attrs(attrs)
																.value(model.path ?? source.filename)
																.onMount(FocusOnMount({ enabled: true }))
																.on("input", ({ value }) => Message.ChangePath({ path: value })),
														],
													),
													canStage || path === ""
														? null
														: h.p
																.attrs(sx(ui.controlHint))
																.children(
																	validPath(path)
																		? `A version can contain up to ${MAX_ARTIFACT_FILES} files.`
																		: "Use a relative path such as reports/notes.txt, without . or .. segments.",
																),
													Button(h, { size: "sm", variant: "outline" })
														.disabled(!canStage)
														.on("click", Message.Stage())
														.children(replacing ? "Replace in draft" : "Add to draft"),
												],
										Button(h, { size: "sm", variant: "ghost" })
											.on("click", Message.ChooseAnother())
											.children("Change file"),
									),
					problem === null || pending
						? null
						: Callout(
								h,
								"error",
								problem.kind === "conflict"
									? [
											"Another version was saved while you were editing. Your draft is still here. ",
											h.a
												.attrs({
													href: artifactPath(h.props.artifact.id),
													target: "_blank",
													rel: "noopener noreferrer",
												})
												.children("Review latest"),
										]
									: problem.accepted
										? ["Your version was accepted. Check the saved version."]
										: problem.kind === "unknown"
											? [
													"The save may have completed. Check the save by retrying the same version.",
												]
											: [problem.message],
							),
					empty && editing
						? h.p
								.attrs({ role: "status", ...sx(ui.controlHint) })
								.children("A version needs at least one file.")
						: null,
					h.div.attrs(sx(styles.row)).children(
						problem?.kind === "conflict"
							? Button(h, { size: "sm", variant: "outline" })
									.on("click", Message.Reload())
									.children("Discard draft and reload")
							: Button(h, { size: "sm" })
									.onMount(FocusOnMount({ enabled: model.focusSave }))
									.disabled(
										pending ||
											edits.length === 0 ||
											empty ||
											model.source !== null ||
											model.uploadBlocked,
									)
									.on("click", Message.Save())
									.children(
										checking
											? pending
												? "Checking…"
												: "Check saved version"
											: pending
												? "Saving…"
												: replay
													? "Retry save"
													: `Save v${next}`,
									),
						Button(h, { size: "sm", variant: "ghost" })
							.disabled(pending)
							.on("click", Message.Cancel())
							.children("Cancel draft"),
					),
				)
			return h.div.children(
				signIn,
				h.div
					.attrs({
						hidden: previewSignIn ? "" : undefined,
						inert: previewSignIn ? "" : undefined,
					})
					.children(savingSignIn && !previewSignIn ? null : form),
			)
		},
	})
	.pipe(Component.provide([ReadSource.layer, SaveVersion.layer, RefreshArtifact.layer]))
