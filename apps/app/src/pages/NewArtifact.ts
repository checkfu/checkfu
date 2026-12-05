import { MAX_ARTIFACT_NAME_LENGTH, MAX_ARTIFACT_PATH_LENGTH } from "@checkfu/sdk/Limits"
import { ARTIFACT_PATH } from "@checkfu/sdk/PathSegment"
import { PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import {
	apiRequest,
	checkfu,
	errorMessage,
	isAcceptedReceipt,
	isSignedOut,
	newIdempotencyKey,
} from "../api.ts"
import {
	CatalogChanged,
	CollectionError,
	collectionError,
	routeLink,
} from "../effect-ui/Collection.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { artifactPath, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { settled } from "../mutation-receipt.ts"
import { WorkspaceFileUpload } from "./WorkspaceFiles.ts"
import { WorkspaceSavedFiles } from "./WorkspaceSavedFiles.ts"

const styles = stylex.create({
	page: { display: "flex", flexDirection: "column", gap: space.xl },
	form: { display: "flex", flexDirection: "column", gap: space.xl, maxWidth: "36rem" },
	source: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
		padding: space.lg,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
	},
	sourceInfo: { display: "flex", flexDirection: "column", gap: space.xs, minWidth: 0 },
	filename: { overflowWrap: "anywhere" },
	submit: { alignSelf: "flex-start" },
})
const SignIn = Component.lazy("NewArtifactSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)
const ArtifactDraft = Schema.Struct({
	fileId: Schema.String,
	name: Schema.String,
	path: Schema.String,
})
const Attempt = Schema.Struct({ ...ArtifactDraft.fields, key: Schema.String })
const Problem = Schema.Struct({ detail: Schema.String, signedOut: Schema.Boolean })
const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Pick: { id: Schema.String },
	UploadBlocked: { blocked: Schema.Boolean },
	Reload: { id: Schema.String },
	ChangeSource: {},
	ChangeName: { value: Schema.String },
	ChangePath: { value: Schema.String },
	Authenticated: {},
	Submit: {},
	Created: { href: Schema.String },
	Pending: { href: Schema.String },
	Failed: { problem: Problem },
})

const FileKey = { id: Schema.String }
class ReadSource extends Query.Service<ReadSource>()("dashboard/NewArtifact/ReadSource", {
	args: FileKey,
	success: Schema.Struct({ id: Schema.String, filename: Schema.String, size: Schema.Int }),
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
class ReloadSource extends Command.Service<ReloadSource>()("dashboard/NewArtifact/ReloadSource", {
	args: FileKey,
	invalidates: (args) => [ReadSource.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

class CreateArtifact extends Command.Service<CreateArtifact>()("dashboard/NewArtifact/Create", {
	args: Attempt.fields,
	success: Message,
	invalidates: () => [CatalogChanged],
}) {
	static readonly layer = this.toLayer(({ fileId, name, path, key }) =>
		Effect.promise(async (signal) => {
			try {
				const artifact = await settled(
					(id) => checkfu.artifacts.retrieve(id, signal),
					await apiRequest("artifacts.create", {
						body: { name, files: [{ file_id: fileId, path }] },
						idempotencyKey: key,
						signal,
					}),
				)
				return Message.Created({ href: artifactPath(artifact.id, 1, path) })
			} catch (error) {
				return isAcceptedReceipt(error)
					? Message.Pending({ href: artifactPath(error.id, 1, path) })
					: Message.Failed({
							problem: { detail: errorMessage(error), signedOut: isSignedOut(error) },
						})
			}
		}),
	)
}

const nameError = (name: string) =>
	Array.from(name).length > MAX_ARTIFACT_NAME_LENGTH
		? `Use at most ${MAX_ARTIFACT_NAME_LENGTH} characters.`
		: undefined
const pathError = (path: string) =>
	path === "" ||
	(path.isWellFormed() &&
		Array.from(path).length <= MAX_ARTIFACT_PATH_LENGTH &&
		ARTIFACT_PATH.test(path))
		? undefined
		: "Use a relative path such as reports/notes.txt, without . or .. segments."
const sameDraft = (
	attempt: typeof Attempt.Type,
	{ fileId, name, path }: typeof ArtifactDraft.Type,
) => attempt.fileId === fileId && attempt.name === name && attempt.path === path
const draftOf = (
	source: { readonly id: string; readonly filename: string },
	name: string | null,
	path: string | null,
) => ({
	fileId: source.id,
	name: (name ?? source.filename).trim(),
	path: path ?? source.filename,
})

export const NewArtifact = Html.component({
	name: "NewArtifact",
	props: Schema.Struct({ file: Schema.optionalKey(Schema.String) }),
	model: Schema.Struct({
		file: Schema.NullOr(Schema.String),
		uploadBlocked: Schema.Boolean,
		name: Schema.NullOr(Schema.String),
		path: Schema.NullOr(Schema.String),
		saving: Schema.Boolean,
		attempt: Schema.NullOr(Attempt),
		pending: Schema.NullOr(Schema.String),
		problem: Schema.NullOr(Problem),
	}),
	message: Message,
	restore: false,
	queries: {
		source: {
			query: ReadSource,
			args: ({ model }) => (model.file === null ? undefined : { id: model.file }),
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => ({
			file: props.file ?? null,
			uploadBlocked: false,
			name: null,
			path: null,
			saving: false,
			attempt: null,
			pending: null,
			problem: null,
		}),
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Pick: ($, { id }) =>
				$.evolve({ file: id, uploadBlocked: false, name: null, path: null, problem: null }),
			UploadBlocked: ($, { blocked }) => $.evolve({ uploadBlocked: blocked }),
			Reload: ($, { id }) => $.run(ReloadSource.make({ id })),
			ChangeSource: ($) => $.evolve({ file: null, name: null, path: null, problem: null }),
			ChangeName: ($, { value }) => $.evolve({ name: value, problem: null }),
			ChangePath: ($, { value }) => $.evolve({ path: value, problem: null }),
			Authenticated: ($) => {
				const { file } = $.model
				return file === null
					? $.model
					: $.evolve({ problem: null }).run(ReloadSource.make({ id: file }))
			},
			Submit: ($) => {
				const source = valueOf($.queries.source)
				if (source === undefined || $.model.saving || $.model.pending !== null) {
					return $.model
				}
				const draft = draftOf(source, $.model.name, $.model.path)
				if (
					draft.name === "" ||
					draft.path === "" ||
					nameError(draft.name) ||
					pathError(draft.path)
				) {
					return $.model
				}
				const { attempt } = $.model
				const submission = {
					...draft,
					key: attempt !== null && sameDraft(attempt, draft) ? attempt.key : newIdempotencyKey(),
				}
				return $.evolve({ saving: true, attempt: submission, problem: null }).run(
					CreateArtifact.make(submission),
				)
			},
			Created: ($, { href }) => $.run(Navigate.make({ href })),
			Pending: ($, { href }) => $.evolve({ saving: false, pending: href }),
			Failed: ($, { problem }) => $.evolve({ saving: false, problem }),
		},
		view: (h, model) => {
			const source = valueOf(h.queries.source)
			const sourceError = h.queries.source.waiting ? undefined : errorOf(h.queries.source)
			if (model.problem?.signedOut === true || sourceError?.signedOut === true) {
				return SignIn(h, {
					props: {
						embedded: true,
						idPrefix: "artifact-sign-in",
						description:
							model.attempt === null
								? "Sign in again to load the selected File."
								: "Your Artifact draft is still here. Sign in again to retry creation.",
					},
					onEmit: { Authenticated: () => Message.Authenticated() },
					fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
				})
			}
			const link = (href: string, label: string) =>
				routeLink(h, href, Message.Navigate({ href })).attrs(sx(ui.underlined)).children(label)
			const header = PageHeader(h, {
				title: "Create artifact",
				breadcrumb: [link("/artifacts", "Artifacts")],
				description: "Save a private, versioned copy of a File.",
			})
			const { file } = model
			if (file === null) {
				return h.div.attrs(sx(styles.page)).children(
					header,
					h.div.attrs(sx(styles.form)).children(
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
					),
				)
			}
			const blocked = model.saving || model.pending !== null
			const draft = source === undefined ? undefined : draftOf(source, model.name, model.path)
			const retrying =
				model.attempt !== null && draft !== undefined && sameDraft(model.attempt, draft)
			const nameProblem = draft === undefined ? undefined : nameError(draft.name)
			const pathProblem = draft === undefined ? undefined : pathError(draft.path)
			return h.div.attrs(sx(styles.page)).children(
				header,
				h.form
					.attrs(sx(styles.form))
					.on("submit", Message.Submit())
					.children(
						h.div.attrs(sx(styles.source)).children(
							source === undefined
								? sourceError === undefined
									? h.p.attr("role", "status").children("Loading File…")
									: Callout(h, "error", [
											sourceError.unavailable
												? "This File is no longer available."
												: sourceError.message,
										])
								: h.div
										.attrs(sx(styles.sourceInfo))
										.children(
											h.span.attrs(sx(ui.hint)).children("Source file"),
											h.span
												.attrs(sx(styles.filename))
												.children(
													source.filename,
													h.span
														.attrs(sx(ui.muted))
														.children(` · ${source.size.toLocaleString()} bytes`),
												),
										),
							Button(h, { variant: "outline", size: "sm" })
								.disabled(blocked)
								.on("click", Message.ChangeSource())
								.children("Change file"),
							sourceError !== undefined && !sourceError.unavailable
								? Button(h, { variant: "outline", size: "sm" })
										.on("click", Message.Reload({ id: file }))
										.children("Retry File")
								: null,
						),
						draft === undefined
							? null
							: [
									Field(
										h,
										{
											id: "artifact-create-name",
											label: "Artifact name",
											...(nameProblem === undefined ? {} : { error: nameProblem }),
										},
										(attrs) => [
											Input(h, { invalid: nameProblem !== undefined })
												.attrs({ ...attrs, required: "" })
												.onMount(FocusOnMount({ enabled: !retrying }))
												.disabled(blocked)
												.value(model.name ?? source?.filename ?? "")
												.on("input", ({ value }) => Message.ChangeName({ value })),
										],
									),
									Field(
										h,
										{
											id: "artifact-create-path",
											label: "Path inside artifact",
											...(pathProblem === undefined ? {} : { error: pathProblem }),
										},
										(attrs) => [
											Input(h, { invalid: pathProblem !== undefined })
												.attrs({ ...attrs, required: "" })
												.disabled(blocked)
												.value(draft.path)
												.on("input", ({ value }) => Message.ChangePath({ value })),
										],
									),
									Button(h, { type: "submit", style: styles.submit })
										.onMount(FocusOnMount({ enabled: retrying }))
										.disabled(
											blocked ||
												draft.name === "" ||
												draft.path === "" ||
												nameProblem !== undefined ||
												pathProblem !== undefined,
										)
										.children(model.saving ? "Creating…" : "Create artifact"),
								],
						model.problem === null ? null : Callout(h, "error", [model.problem.detail]),
						model.pending === null
							? null
							: Callout(h, "info", [
									"Artifact creation was accepted. It may take a moment to appear. ",
									link(model.pending, "Open artifact"),
								]),
					),
			)
		},
	})
	.pipe(Component.provide([ReadSource.layer, ReloadSource.layer, CreateArtifact.layer]))
