import type { JsonSession } from "@checkfu/sdk/client"
import { Description, DescriptionList } from "@checkfu/ui/collection"
import { Button, Callout, Input } from "@checkfu/ui/controls"
import { shortId } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import type { View } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { sessionDetails } from "../session-details-api.ts"
import { errorMessage } from "../api.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { artifactPath, hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { SessionSnapshot } from "../effect-ui/SessionData.ts"
import { describeResource } from "../session-resources.ts"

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

function resourceList<M>(
	h: Html.H<M>,
	session: JsonSession,
	open: boolean,
	expanded: boolean,
	toggle: (open: boolean) => M,
	navigate: (href: string) => M,
): View.Content<M> {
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
		session.resources.length === 0
			? null
			: h.details
					.attrs(sx(styles.details))
					.open(expanded)
					.on("toggle", ({ open }) => toggle(open))
					.children(
						h.summary.attrs(sx(styles.summary)).children(`Resources (${session.resources.length})`),
						DescriptionList(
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
													resource.type === "file"
														? null
														: h.span.attrs(sx(ui.codeMuted)).children(resource.mount_path),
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
					),
	)
}

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Toggled: { open: Schema.Boolean },
})
const Events = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean } })

export const SessionResources = Html.component({
	name: "SessionResources",
	props: Schema.Struct({
		session: SessionSnapshot,
		open: Schema.Boolean,
		expanded: Schema.Boolean,
	}),
	events: Events,
	model: Schema.Null,
	message: Message,
	restore: false,
}).make({
	init: () => null,
	update: {
		Navigate: ($, { href }) => $.run(Navigate.make({ href })),
		Toggled: ($, { open }) => $.emit(Events.Toggled({ open })),
	},
	view: (h) =>
		resourceList(
			h,
			h.props.session,
			h.props.open,
			h.props.expanded,
			(open) => Message.Toggled({ open }),
			(href) => Message.Navigate({ href }),
		),
})
