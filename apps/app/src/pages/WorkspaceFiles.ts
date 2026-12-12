import {
	MAX_FILE_BYTES,
	MAX_FILE_LIFETIME_SECONDS,
	MIN_FILE_LIFETIME_SECONDS,
} from "@checkfu/sdk/Limits"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Subscription, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema, Stream } from "effect"
import { errorMessage, isSignedOut, newIdempotencyKey } from "../api.ts"
import { SavedFilesChanged } from "../effect-ui/Collection.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { AttachmentRecovery } from "./attachment-recovery.ts"

const SignIn = Component.lazy("FileUploadSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", gap: space.md },
	upload: {
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		padding: space.lg,
	},
	dropTarget: { borderStyle: "dashed" },
	dragging: { borderStyle: "solid", borderColor: color.primary, backgroundColor: color.accent },
	row: { display: "flex", flexWrap: "wrap", gap: space.md },
	retention: { maxWidth: "12rem" },
	picker: {
		width: "min(100%, 10rem)",
		minHeight: 36,
		padding: 0,
		borderRadius: radius.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.outlineBorder,
		backgroundColor: { default: color.outlineBackground, ":hover": color.muted },
		outline: {
			default: "none",
			":focus-visible": `3px solid color-mix(in oklab, ${color.focus} 50%, transparent)`,
		},
		outlineOffset: 2,
		fontSize: 0,
		color: "transparent",
		cursor: "pointer",
		"::file-selector-button": {
			width: "100%",
			minHeight: 34,
			paddingInline: space.control,
			margin: 0,
			borderWidth: 0,
			backgroundColor: "transparent",
			color: color.foreground,
			fontFamily: font.sans,
			fontSize: font.sm,
			fontWeight: 500,
			cursor: "pointer",
		},
	},
	hidden: { display: "none" },
	fileStatus: {
		position: { default: "static", ":empty": "absolute" },
		overflowWrap: "anywhere",
	},
})
const Lifetime = Schema.NullOr(Schema.Int)
const oneDay = 24 * MIN_FILE_LIFETIME_SECONDS
const fileLifetimes = [
	{ seconds: null, label: "Until deleted" },
	{ seconds: MIN_FILE_LIFETIME_SECONDS, label: "1 hour" },
	{ seconds: oneDay, label: "1 day" },
	{ seconds: 7 * oneDay, label: "7 days" },
	{ seconds: 30 * oneDay, label: "30 days" },
	{ seconds: 90 * oneDay, label: "90 days" },
	{ seconds: MAX_FILE_LIFETIME_SECONDS, label: "365 days" },
]
const Attempt = Schema.Struct({ key: Schema.String, name: Schema.String, lifetime: Lifetime })
const UploadProps = Schema.Struct({
	mode: Schema.Literals(["attachment", "upload", "library"]),
	attachmentRecovery: Schema.optionalKey(AttachmentRecovery),
})
const recoveryFor = (props: typeof UploadProps.Type, attempt: typeof Attempt.Type | null) =>
	props.attachmentRecovery?.key === attempt?.key ? props.attachmentRecovery?.phase : undefined
const UploadError = Schema.Struct({ message: Schema.String, signedOut: Schema.Boolean })
const FileRef = Schema.instanceOf(File)
const idle = {
	attempt: null,
	lifetime: null,
	pending: false,
	error: null,
	dragging: false,
	multipleDropped: false,
}
const chooseHelp = `Drag a file here. Up to ${MAX_FILE_BYTES / 1024 / 1024} MiB.`
const RetryUpload = Html.ref("WorkspaceFileUpload.retry", "button")
const Message = UiSchema.TaggedEnum({
	Picked: { file: FileRef },
	ChangedLifetime: { value: Schema.String },
	Dragging: { over: Schema.Boolean },
	MultipleDropped: {},
	Retry: {},
	RequestSignIn: {},
	Authenticated: {},
	Cancel: {},
	Uploaded: { key: Schema.String, id: Schema.String },
	Failed: { key: Schema.String, error: UploadError },
})
const UploadEvents = UiSchema.TaggedEnum({
	Uploaded: { id: Schema.String },
	Blocked: { blocked: Schema.Boolean },
	SignInRequired: { key: Schema.String },
})

class RefreshSavedFiles extends Command.Service<RefreshSavedFiles>()(
	"dashboard/Upload/RefreshSavedFiles",
	{
		args: {},
		invalidates: () => [SavedFilesChanged],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

// A File is needed to retry the same upload. It stays outside the serializable
// model and is released on completion, cancellation, or component exit.
const attempts = new Map<string, File>()
class Upload extends Command.Service<Upload>()("dashboard/UploadWorkspaceFile", {
	args: { attempt: Attempt, file: Schema.optionalKey(FileRef) },
	success: Message,
	mode: "switch",
	invalidates: () => [SavedFilesChanged],
}) {
	static readonly layer = this.toLayer(({ attempt, file }) =>
		Effect.promise(async (signal) => {
			try {
				const chosen = file ?? attempts.get(attempt.key)
				if (chosen === undefined) {
					return Message.Failed({
						key: attempt.key,
						error: { message: "Choose the File again before retrying.", signedOut: false },
					})
				}
				attempts.set(attempt.key, chosen)
				const { uploadFile } = await import("../file-upload-api.ts")
				const saved = await uploadFile(chosen, attempt.key, signal, attempt.lifetime ?? undefined)
				attempts.delete(attempt.key)
				return Message.Uploaded({ key: attempt.key, id: saved.id })
			} catch (error) {
				return Message.Failed({
					key: attempt.key,
					error: { message: errorMessage(error), signedOut: isSignedOut(error) },
				})
			}
		}),
	)
}

export const WorkspaceFileUpload = Html.component({
	name: "WorkspaceFileUpload",
	props: UploadProps,
	model: Schema.Struct({
		attempt: Schema.NullOr(Attempt),
		lifetime: Lifetime,
		pending: Schema.Boolean,
		error: Schema.NullOr(UploadError),
		dragging: Schema.Boolean,
		multipleDropped: Schema.Boolean,
	}),
	message: Message,
	events: UploadEvents,
	restore: false,
})
	.make({
		init: () => idle,
		subscriptions: ({ model }) =>
			model.attempt === null
				? []
				: [
						Subscription.make("workspace-upload", model.attempt.key, () => {
							const key = model.attempt?.key
							return Stream.fromEffect(
								Effect.acquireUseRelease(
									Effect.void,
									() => Effect.never,
									() =>
										Effect.sync(() => {
											if (key !== undefined) {
												attempts.delete(key)
											}
										}),
								),
							)
						}),
					],
		update: {
			Picked: ($, { file }) => {
				if ($.model.pending) {
					return $.model
				}
				const lifetime = $.model.lifetime
				const attempt = { key: newIdempotencyKey(), name: file.name, lifetime }
				return $.evolve({ ...idle, attempt, lifetime, pending: true })
					.emit(UploadEvents.Blocked({ blocked: true }))
					.run(Upload.make({ attempt, file }))
			},
			ChangedLifetime: ($, { value }) => {
				const choice = fileLifetimes.find(({ seconds }) => String(seconds ?? "") === value)
				return $.model.attempt === null && choice !== undefined
					? $.evolve({ lifetime: choice.seconds })
					: $.model
			},
			Dragging: ($, { over }) => $.evolve({ dragging: over && !$.model.pending }),
			MultipleDropped: ($) => $.evolve({ dragging: false, multipleDropped: true }),
			Retry: ($) =>
				$.model.pending ||
				$.model.attempt === null ||
				($.model.error?.signedOut === true && recoveryFor($.props, $.model.attempt) !== "ready")
					? $.model
					: $.evolve({ pending: true, error: null, multipleDropped: false }).run(
							Upload.make({ attempt: $.model.attempt }),
						),
			RequestSignIn: ($) =>
				$.model.attempt === null
					? $.model
					: $.emit(UploadEvents.SignInRequired({ key: $.model.attempt.key })),
			Authenticated: ($) =>
				$.model.error?.signedOut === true
					? $.evolve({ error: null }).run(
							RefreshSavedFiles.make({}),
							HtmlCommand.focus(RetryUpload, () => Component.noop),
						)
					: $.model,
			Cancel: ($) =>
				$.evolve(idle)
					.run(Command.interrupt(Upload))
					.emit(UploadEvents.Blocked({ blocked: false })),
			Uploaded: ($, { key, id }) =>
				$.model.attempt?.key !== key ? $.model : $.evolve(idle).emit(UploadEvents.Uploaded({ id })),
			Failed: ($, { key, error }) => {
				if ($.model.attempt?.key !== key) {
					return $.model
				}
				const failed = $.evolve({ pending: false, error })
				return $.props.mode === "attachment" && error.signedOut
					? failed.emit(UploadEvents.SignInRequired({ key }))
					: failed
			},
		},
		view: (h, { attempt, lifetime, pending, error, dragging, multipleDropped }) => {
			const attachment = h.props.mode === "attachment"
			if (!attachment && error?.signedOut === true) {
				return h.div.attrs(sx(styles.stack)).children(
					SignIn(h, {
						props: {
							embedded: true,
							idPrefix: "file-upload-sign-in",
							description: "Your file is still selected. Sign in to retry the upload.",
						},
						onEmit: () => Message.Authenticated(),
						fallback: () => h.p.attr("role", "status").children("Loading sign-in…"),
					}),
					h.div.children(
						Button(h, { size: "sm", variant: "ghost" })
							.on("click", Message.Cancel())
							.children("Cancel upload"),
					),
				)
			}
			const action = attachment ? "attachment" : "upload"
			const phase = recoveryFor(h.props, attempt)
			const newlySignedIn = error?.signedOut === true && phase === "ready"
			const requiresSignIn = error?.signedOut === true && !newlySignedIn
			return h.div
				.attrs(
					sx(
						styles.stack,
						styles.upload,
						!pending && styles.dropTarget,
						dragging && styles.dragging,
					),
				)
				.dropTarget({ accepts: ["Files"], dropEffect: "copy" })
				.on("dragenter", Message.Dragging({ over: true }))
				.on("dragleave", Message.Dragging({ over: false }))
				.on("drop", ({ files }) => {
					if (pending || files[0] === undefined) {
						return undefined
					}
					return files.length === 1 ? Message.Picked({ file: files[0] }) : Message.MultipleDropped()
				})
				.children(
					h.props.mode === "library"
						? Field(
								h,
								{
									id: "workspace-upload-retention",
									label: "File retention",
									style: styles.retention,
								},
								(attrs) => [
									Select(h)
										.attrs(attrs)
										.value(String(lifetime ?? ""))
										.disabled(attempt !== null)
										.on("change", ({ value }) => Message.ChangedLifetime({ value }))
										.children(
											fileLifetimes.map(({ seconds, label }) =>
												h.option
													.key(label)
													.attr("value", String(seconds ?? ""))
													.children(label),
											),
										),
								],
							)
						: null,
					Field(
						h,
						{
							id: "workspace-upload",
							...(pending ? { style: styles.hidden } : {}),
							...(action === "upload"
								? { label: "Upload a file", description: chooseHelp }
								: {
										label: "Attach a file",
										description: `${chooseHelp} Files mount read-only under /mnt/session/uploads.`,
									}),
						},
						(attrs) => [
							h.input
								.attrs({ ...attrs, type: "file", ...sx(styles.picker) })
								.value("")
								.disabled(pending)
								.on("change", ({ files }) =>
									files[0] === undefined ? Message.Cancel() : Message.Picked({ file: files[0] }),
								),
						],
					),
					multipleDropped ? Callout(h, "error", ["Drop one file at a time."]) : null,
					h.p
						.attrs({ role: "status", ...sx(ui.hint, styles.fileStatus) })
						.children(
							attempt === null ? null : pending ? `Uploading ${attempt.name}…` : attempt.name,
						),
					attempt === null
						? null
						: h.div.attrs(sx(styles.row)).children(
								pending || (requiresSignIn && phase === "sign-in")
									? null
									: requiresSignIn
										? Button(h, { size: "sm" })
												.key("sign-in")
												.onMount(FocusOnMount({ enabled: phase === "dismissed" }))
												.on("click", Message.RequestSignIn())
												.children("Sign in to retry attachment")
										: Button(h, { size: "sm" })
												.key("retry")
												.ref(RetryUpload)
												.onMount(FocusOnMount({ enabled: newlySignedIn }))
												.on("click", Message.Retry())
												.children(`Retry ${action}`),
								Button(h, { size: "sm", variant: "ghost" })
									.on("click", Message.Cancel())
									.children(`Cancel ${action}`),
							),
					error === null || newlySignedIn
						? null
						: Callout(h, "error", [
								error.signedOut ? "Your file is still selected." : error.message,
							]),
				)
		},
	})
	.pipe(Component.provide([Upload.layer, RefreshSavedFiles.layer]))

export const WorkspaceSavedFiles = Component.lazy("WorkspaceSavedFiles", () =>
	import("./WorkspaceSavedFiles.ts").then(({ WorkspaceSavedFiles }) => WorkspaceSavedFiles),
)
