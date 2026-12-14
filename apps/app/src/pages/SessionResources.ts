import { sessionsResourcesAdd, sessionsResourcesDelete } from "@checkfu/sdk/fetch"
import type { JsonSession } from "@checkfu/sdk/client"
import { Description, DescriptionList } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { sessionDetails } from "../session-details-api.ts"
import { apiRequest, errorMessage } from "../api.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { artifactPath, hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { SessionSnapshot } from "../effect-ui/SessionData.ts"
import { ListSavedFiles, ReloadSavedFiles } from "../effect-ui/SavedFilesData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { describeResource } from "../session-resource-summary.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", rowGap: space.md },
	row: { display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: space.md },
	form: { display: "flex", flexWrap: "wrap", gap: space.md },
	input: { flex: 1, minWidth: 0 },
	details: {
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.lg,
		fontSize: font.sm,
	},
	summary: {
		cursor: "pointer",
		fontWeight: 500,
	},
})
const AttachTrigger = Html.ref("SessionResources.attach", "button")
const FileSearch = Html.ref("SessionResources.search", "input")
const ResourceSummary = Html.ref("SessionResources.summary", "summary")

const FileChange = Schema.Union([
	Schema.Struct({
		operation: Schema.Literal("attach"),
		id: Schema.String,
		name: Schema.String,
		path: Schema.String,
	}),
	Schema.Struct({
		operation: Schema.Literal("detach"),
		id: Schema.String,
		name: Schema.String,
	}),
])

class ChangeSessionFile extends Command.Service<ChangeSessionFile>()(
	"dashboard/ChangeSessionFile",
	{
		args: { sessionId: Schema.String, change: FileChange },
		success: Schema.NullOr(Schema.String),
	},
) {
	static readonly layer = this.toLayer(({ sessionId, change }) =>
		Effect.promise(async (signal) => {
			try {
				if (change.operation === "attach") {
					await apiRequest(sessionsResourcesAdd, {
						path: { session_id: sessionId },
						body: {
							type: "file",
							file_id: change.id,
							...(change.path === "" ? {} : { mount_path: change.path }),
						},
						signal,
					})
				} else {
					await apiRequest(sessionsResourcesDelete, {
						path: { session_id: sessionId, resource_id: change.id },
						signal,
					})
				}
				return null
			} catch (error) {
				return errorMessage(error)
			}
		}),
	)
}

const Token = Schema.Redacted(Schema.String)
const TokenInput = Html.ref("RepositoryToken.input", "input")
const ReplaceToken = Html.ref("RepositoryToken.replace", "button")
const TokenKey = { sessionId: Schema.String, resourceId: Schema.String }
class RotateToken extends Command.Service<RotateToken>()("dashboard/RotateSessionToken", {
	args: { ...TokenKey, token: Token },
	success: Schema.NullOr(Schema.String),
}) {
	static readonly layer = this.toLayer(({ sessionId, resourceId, token }) =>
		Effect.promise(async () => {
			try {
				await sessionDetails.rotateToken(sessionId, resourceId, Redacted.value(token))
				return null
			} catch (error) {
				return errorMessage(error)
			}
		}),
	)
}
const TokenMessage = UiSchema.TaggedEnum({
	Edit: {},
	Cancel: {},
	Set: { token: Token },
	Submit: {},
	Saved: { error: Schema.NullOr(Schema.String) },
})
const RepositoryToken = Html.component({
	name: "RepositoryToken",
	props: Schema.Struct({ ...TokenKey, repository: Schema.String }),
	model: Schema.Struct({
		token: Schema.NullOr(Token),
		pending: Schema.Boolean,
		saved: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: TokenMessage,
	restore: false,
})
	.make({
		init: () => ({ token: null, pending: false, saved: false, error: null }),
		update: {
			Edit: ($) =>
				$.evolve({ token: Redacted.make(""), saved: false, error: null }).run(
					HtmlCommand.focus(TokenInput, () => Component.noop),
				),
			Cancel: ($) =>
				$.model.pending
					? $.model
					: $.evolve({ token: null, error: null }).run(
							HtmlCommand.focus(ReplaceToken, () => Component.noop),
						),
			Set: ($, { token }) => ($.model.pending ? $.model : $.evolve({ token })),
			Submit: ($) => {
				const { token, pending } = $.model
				return pending || token === null || Redacted.value(token) === ""
					? $.model
					: $.evolve({ pending: true, error: null }).run(
							Command.map(
								RotateToken.make({
									sessionId: $.props.sessionId,
									resourceId: $.props.resourceId,
									token,
								}),
								(error) => TokenMessage.Saved({ error }),
							),
						)
			},
			Saved: ($, { error }) =>
				error === null
					? $.evolve({ pending: false, error, token: null, saved: true }).run(
							HtmlCommand.focus(ReplaceToken, () => Component.noop),
						)
					: $.evolve({ pending: false, error }).run(
							HtmlCommand.focus(TokenInput, () => Component.noop),
						),
		},
		view: (h, { token, pending, saved, error }) =>
			h.div.children(
				token === null
					? Button(h, { variant: "ghost", size: "sm" })
							.ref(ReplaceToken)
							.attr("aria-label", `Replace token for ${h.props.repository}`)
							.on("click", TokenMessage.Edit())
							.children("Replace token")
					: h.div.attrs(sx(styles.stack)).children(
							h.form
								.attrs(sx(styles.form))
								.on("submit", TokenMessage.Submit())
								.children(
									Input(h, { style: styles.input })
										.ref(TokenInput)
										.attrs({ type: "password", autocomplete: "off", "aria-label": "New token" })
										.value(Redacted.value(token))
										.disabled(pending)
										.on("input", ({ value }) => TokenMessage.Set({ token: Redacted.make(value) })),
									Button(h, { type: "submit", size: "sm" })
										.disabled(pending || Redacted.value(token) === "")
										.children(pending ? "Saving…" : "Save token"),
									Button(h, { size: "sm", variant: "ghost" })
										.disabled(pending)
										.on("click", TokenMessage.Cancel())
										.children("Cancel"),
								),
							error === null ? null : Callout(h, "error", [error]),
						),
				h.p
					.attrs({ role: "status", ...sx(ui.controlHint) })
					.children(saved ? "Repository token saved." : null),
			),
	})
	.pipe(Component.provide(RotateToken.layer))

const resourceHref = (resource: JsonSession["resources"][number]) => {
	switch (resource.type) {
		case "file":
			return hrefWith("/files", { file: resource.file_id })
		case "memory_store":
			return `/memory-stores/${encodeURIComponent(resource.memory_store_id)}`
		case "artifact":
		case "skill":
			return artifactPath(resource.artifact_id, resource.version)
		case "github_repository":
			return undefined
	}
}

function resourceList<M, const Controls extends View.Children<M>>(
	h: Html.H<M>,
	session: JsonSession,
	open: boolean,
	expanded: boolean,
	toggle: (open: boolean) => M,
	navigate: (href: string) => M,
	fileActions: {
		readonly controls: Controls
		readonly detach: (id: string, name: string) => M
		readonly busy: boolean
	},
) {
	const link = (href: string, label: string, description?: string) =>
		routeLink(h, href, navigate(href))
			.attrs({ ...sx(ui.underlined), "aria-label": description })
			.children(label)
	const binding = (credential: string, vault: string | undefined, env?: string | null) =>
		h.span
			.attrs(sx(ui.codeSmall))
			.children(
				`Credential ${shortId(credential)}`,
				vault === undefined
					? null
					: [" in ", link(`/vaults/${encodeURIComponent(vault)}`, `vault ${shortId(vault)}`)],
				env === null || env === undefined ? null : ` · $${env}`,
			)
	return h.div.attrs(sx(styles.stack)).children(
		session.mcp_server_credentials.length === 0
			? null
			: DescriptionList(
					h,
					session.mcp_server_credentials.flatMap((entry) =>
						Description(h, `MCP server ${entry.mcp_server_name}`, [
							binding(entry.credential_id, entry.vault_id),
						]),
					),
				),
		session.machine_credentials.length === 0
			? null
			: DescriptionList(
					h,
					session.machine_credentials.flatMap((entry) =>
						Description(h, "Machine credential", [
							binding(entry.credential_id, entry.vault_id, entry.env),
						]),
					),
				),
		!open && session.resources.length === 0
			? null
			: h.details
					.attrs(sx(styles.details))
					.open(expanded)
					.on("toggle", ({ open }) => toggle(open))
					.children(
						h.summary
							.ref(ResourceSummary)
							.attrs(sx(styles.summary))
							.children(`Resources (${session.resources.length})`),
						session.resources.length === 0
							? null
							: DescriptionList(
									h,
									session.resources.flatMap((resource) => {
										const { label, name, detail } = describeResource(resource)
										const href = resourceHref(resource)
										const linkLabel =
											resource.type === "artifact" || resource.type === "skill"
												? `${label} ${name}, ${detail}, ${resource.artifact_id}`
												: undefined
										return Description(h, label, [
											h.div
												.key(resource.id)
												.attrs(sx(styles.stack))
												.children(
													h.div
														.attrs(sx(styles.row))
														.children(
															href === undefined ? name : link(href, name, linkLabel),
															h.span.attrs(sx(ui.muted)).children(detail),
															resource.type !== "file"
																? h.span.attrs(sx(ui.codeMuted)).children(resource.mount_path)
																: open
																	? Button(h, { size: "sm", variant: "ghost" })
																			.attr("aria-label", `Detach ${name}`)
																			.disabled(fileActions.busy)
																			.on("click", fileActions.detach(resource.id, name))
																			.children("Detach")
																	: null,
														),
													open && resource.type === "github_repository"
														? RepositoryToken(h, {
																key: resource.id,
																props: {
																	sessionId: session.id,
																	resourceId: resource.id,
																	repository: name,
																},
															})
														: null,
												),
										])
									}),
								),
						open ? fileActions.controls : null,
					),
	)
}

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Toggled: { open: Schema.Boolean },
	OpenAttach: {},
	CancelAttach: {},
	Search: { text: Schema.String },
	SelectFile: { id: Schema.String },
	SetMountPath: { path: Schema.String },
	MoreFiles: {},
	RetryFiles: {},
	Attach: {},
	Detach: { id: Schema.String, name: Schema.String },
	Changed: { change: FileChange, error: Schema.NullOr(Schema.String) },
})
const Events = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean }, Changed: {} })

export const SessionResources = Html.component({
	name: "SessionResources",
	props: Schema.Struct({
		session: SessionSnapshot,
		open: Schema.Boolean,
		expanded: Schema.Boolean,
	}),
	events: Events,
	model: Schema.Struct({
		attaching: Schema.Boolean,
		search: Schema.String,
		file: Schema.String,
		path: Schema.String,
		pending: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
		status: Schema.String,
	}),
	message: Message,
	restore: false,
	queries: {
		files: {
			query: ListSavedFiles,
			args: ({ model, props }) =>
				model.attaching && props.open ? { filename: model.search.trim() } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({
			attaching: false,
			search: "",
			file: "",
			path: "",
			pending: false,
			error: null,
			status: "",
		}),
		update: ($, message) => {
			const changeFile = (change: typeof FileChange.Type) =>
				$.model.pending || !$.props.open
					? $.model
					: $.evolve({ pending: true, error: null, status: "" }).run(
							Command.map(
								ChangeSessionFile.make({ sessionId: $.props.session.id, change }),
								(error) => Message.Changed({ change, error }),
							),
						)
			switch (message._tag) {
				case "Navigate":
					return $.run(Navigate.make({ href: message.href }))
				case "Toggled":
					return $.emit(Events.Toggled({ open: message.open }))
				case "OpenAttach":
					return $.evolve({ attaching: true, error: null, status: "" }).run(
						HtmlCommand.focus(FileSearch, () => Component.noop),
					)
				case "CancelAttach":
					return $.evolve({ attaching: false, search: "", file: "", path: "", error: null }).run(
						HtmlCommand.focus(AttachTrigger, () => Component.noop),
					)
				case "Search":
					return $.evolve({ search: message.text, file: "" })
				case "SelectFile":
					return $.evolve({ file: message.id })
				case "SetMountPath":
					return $.evolve({ path: message.path })
				case "MoreFiles":
					return $.loadMore("files")
				case "RetryFiles":
					return $.run(ReloadSavedFiles.make({ filename: $.model.search.trim() }))
				case "Attach": {
					const file = valueOf($.queries.files)?.items.find(({ id }) => id === $.model.file)
					return file === undefined
						? $.model
						: changeFile({
								operation: "attach",
								id: file.id,
								name: file.name,
								path: $.model.path.trim(),
							})
				}
				case "Detach":
					return changeFile({ operation: "detach", id: message.id, name: message.name })
				case "Changed": {
					const { change, error } = message
					if (error !== null) {
						return $.evolve({ pending: false, error }).emit(Events.Changed())
					}
					if (change.operation === "attach") {
						return $.evolve({
							attaching: false,
							search: "",
							file: "",
							path: "",
							pending: false,
							status: `Attached ${change.name}.`,
						})
							.run(HtmlCommand.focus(AttachTrigger, () => Component.noop))
							.emit(Events.Changed())
					}
					return $.evolve({
						pending: false,
						status: `Detached ${change.name}. The file is still in Files.`,
					})
						.run(HtmlCommand.focus(ResourceSummary, () => Component.noop))
						.emit(Events.Changed())
				}
			}
		},
		view: (h, model) => {
			const files = valueOf(h.queries.files)
			const filesError = errorOf(h.queries.files)
			const selected = files?.items.find(({ id }) => id === model.file)
			const prefix = "session-attach-file"
			const attach = h.div.attrs(sx(styles.stack)).children(
				model.error === null ? null : Callout(h, "error", [model.error]),
				model.status === "" ? null : h.p.attr("role", "status").children(model.status),
				model.attaching
					? h.form
							.attrs(sx(styles.stack))
							.on("submit", Message.Attach())
							.children(
								Field(h, { id: prefix + "-search", label: "Find a saved file" }, (attrs) => [
									Input(h)
										.ref(FileSearch)
										.attrs({ ...attrs, type: "search" })
										.disabled(model.pending)
										.value(model.search)
										.on("input", ({ value }) => Message.Search({ text: value })),
								]),
								filesError === undefined
									? null
									: Callout(h, "error", [
											filesError.message,
											" ",
											Button(h, { size: "sm", variant: "outline" })
												.on("click", Message.RetryFiles())
												.children("Try again"),
										]),
								files === undefined && filesError === undefined
									? h.p.attr("role", "status").children("Loading saved files…")
									: null,
								Field(h, { id: prefix, label: "File" }, (attrs) => [
									Select(h)
										.attrs(attrs)
										.disabled(model.pending || !files?.items.length)
										.value(model.file)
										.on("change", ({ value }) => Message.SelectFile({ id: value }))
										.children(
											h.option
												.attr("value", "")
												.children(
													files?.items.length === 0 ? "No matching files" : "Choose a file",
												),
											files?.items.map(({ id, name, origin }) =>
												h.option
													.key(id)
													.attr("value", id)
													.children(`${name} · ${origin} · ${shortId(id)}`),
											),
										),
								]),
								files?.more._tag !== "Available" && files?.more._tag !== "Failed"
									? null
									: Button(h, { size: "sm", variant: "ghost" })
											.disabled(model.pending)
											.on("click", Message.MoreFiles())
											.children("Load more files"),
								Field(
									h,
									{
										id: prefix + "-path",
										label: "Mount path",
										description: "Leave blank to use the filename.",
									},
									(attrs) => [
										Input(h)
											.attrs(attrs)
											.disabled(model.pending)
											.value(model.path)
											.on("input", ({ value }) => Message.SetMountPath({ path: value })),
									],
								),
								h.div.attrs(sx(styles.row)).children(
									Button(h, { size: "sm", type: "submit" })
										.disabled(model.pending || selected === undefined)
										.children(model.pending ? "Saving…" : "Attach file"),
									Button(h, { size: "sm", variant: "ghost" })
										.disabled(model.pending)
										.on("click", Message.CancelAttach())
										.children("Cancel"),
								),
							)
					: h.div
							.attrs(sx(styles.row))
							.children(
								Button(h, { size: "sm", variant: "outline" })
									.ref(AttachTrigger)
									.disabled(model.pending)
									.on("click", Message.OpenAttach())
									.children("Attach file"),
							),
			)
			return resourceList(
				h,
				h.props.session,
				h.props.open,
				h.props.expanded,
				(open) => Message.Toggled({ open }),
				(href) => Message.Navigate({ href }),
				{
					controls: [attach],
					detach: (id, name) => Message.Detach({ id, name }),
					busy: model.pending,
				},
			)
		},
	})
	.pipe(Component.provide([ListSavedFiles.layer, ReloadSavedFiles.layer, ChangeSessionFile.layer]))
