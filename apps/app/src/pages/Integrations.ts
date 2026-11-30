import { PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Redacted, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { actionLink, routeLink } from "../effect-ui/Collection.ts"
import {
	EndpointAutomationChoices,
	InboundEndpoint,
	InboundSource,
	ListIncomingEndpoints,
	ReadEndpointUrl,
	ReloadIncomingEndpoints,
} from "../effect-ui/InboundData.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import {
	createBinding,
	isSource,
	providerEvents,
	revokeBinding,
	sources,
} from "../inbound-endpoints.ts"

const Setup = Component.lazy("InboundSetup", () =>
	import("./InboundSetup.ts").then(({ InboundSetup }) => InboundSetup),
)
const styles = stylex.create({
	root: { display: "flex", flexDirection: "column", gap: space.xl, maxWidth: "48rem" },
	stack: { display: "flex", flexDirection: "column", gap: space.md, minWidth: 0 },
	row: {
		display: "flex",
		flexWrap: "wrap",
		gap: space.md,
		alignItems: "center",
		justifyContent: "space-between",
	},
	actions: { display: "flex", flexWrap: "wrap", gap: space.md },
	editor: { maxWidth: "36rem" },
	card: {
		borderColor: color.border,
		borderWidth: 1,
		borderStyle: "solid",
		borderRadius: radius.lg,
		padding: space.lg,
	},
})
const Reveal = Schema.Struct({
	...InboundEndpoint.fields,
	secret: Schema.NullOr(Schema.Redacted(Schema.String)),
})
const Fields = Schema.Record(Schema.String, Schema.String)
const Message = UiSchema.TaggedEnum({
	SelectedSource: { type: InboundSource },
	Create: { fields: Fields },
	Created: { reveal: Reveal },
	Clear: {},
	RequestedRevoke: { id: Schema.String },
	CancelRevoke: {},
	Revoke: {},
	Revoked: { id: Schema.String },
	Failed: { message: Schema.String, action: Schema.Literals(["create", "revoke"]) },
	Retry: {},
	More: {},
	Navigate: { href: Schema.String },
})
const fieldConfigurations: Partial<
	Record<typeof InboundSource.Type, ReadonlyArray<readonly [name: string, label: string]>>
> = {
	github: [["repository_id", "Repository ID"]],
	linear: [["organization_id", "Organization ID"]],
	notion: [["workspace_id", "Workspace ID"]],
	discord: [
		["application_id", "Application ID"],
		["guild_id", "Server ID"],
		["channel_id", "Channel ID"],
		["public_key", "Application public key"],
	],
}

class Create extends Command.Service<Create>()("dashboard/CreateIncomingEndpoint", {
	args: { type: InboundSource, fields: Fields },
	success: Message,
	invalidates: () => [ListIncomingEndpoints.entry({})],
}) {
	static readonly layer = this.toLayer(({ type, fields }) =>
		Effect.promise(async (signal) => {
			try {
				const saved = await createBinding({ ...fields, type }, signal)
				return Message.Created({
					reveal: {
						id: saved.id,
						type: saved.type,
						deployment_id: saved.deployment_id,
						path: saved.path,
						secret: saved.signing_secret === undefined ? null : Redacted.make(saved.signing_secret),
					},
				})
			} catch (error) {
				return Message.Failed({ action: "create", message: errorMessage(error) })
			}
		}),
	)
}
class Revoke extends Command.Service<Revoke>()("dashboard/RevokeIncomingEndpoint", {
	args: { id: Schema.String },
	success: Message,
	invalidates: () => [ListIncomingEndpoints.entry({})],
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				await revokeBinding(id, signal)
				return Message.Revoked({ id })
			} catch (error) {
				return Message.Failed({ action: "revoke", message: errorMessage(error) })
			}
		}),
	)
}

const endpointHref = (endpoint: typeof InboundEndpoint.Type, origin: string | undefined) =>
	origin === undefined ? endpoint.path : new URL(endpoint.path, origin).href
const automationHref = ({ deployment_id }: typeof InboundEndpoint.Type) =>
	`/automations/${encodeURIComponent(deployment_id)}`

export const Integrations = Html.component({
	name: "Integrations",
	props: Schema.Struct({ source: Schema.optionalKey(Schema.String) }),
	model: Schema.Struct({
		source: InboundSource,
		version: Schema.Int,
		reveal: Schema.NullOr(Reveal),
		creating: Schema.Boolean,
		createError: Schema.NullOr(Schema.String),
		revokeTarget: Schema.NullOr(Schema.String),
		revoking: Schema.Boolean,
		revokeError: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		endpoints: { query: ListIncomingEndpoints, args: () => ({}) },
		destination: { query: EndpointAutomationChoices, args: () => ({}) },
		api: { query: ReadEndpointUrl, args: () => ({}) },
	},
})
	.make({
		init: ({ props }) => ({
			source: props.source !== undefined && isSource(props.source) ? props.source : "webhook",
			version: 0,
			reveal: null,
			creating: false,
			createError: null,
			revokeTarget: null,
			revoking: false,
			revokeError: null,
		}),
		update: {
			SelectedSource: ($, { type }) => $.evolve({ source: type }),
			Create: ($, { fields }) =>
				$.model.creating
					? $.model
					: $.evolve({ creating: true, createError: null }).run(
							Create.make({ type: $.model.source, fields }),
						),
			Created: ($, { reveal }) =>
				$.evolve({ reveal, creating: false, version: $.model.version + 1 }),
			Clear: ($) => $.evolve({ reveal: null }),
			RequestedRevoke: ($, { id }) =>
				$.model.revoking ? $.model : $.evolve({ revokeTarget: id, revokeError: null }),
			CancelRevoke: ($) =>
				$.model.revoking ? $.model : $.evolve({ revokeTarget: null, revokeError: null }),
			Revoke: ($) =>
				$.model.revokeTarget === null || $.model.revoking
					? $.model
					: $.evolve({ revoking: true, revokeError: null }).run(
							Revoke.make({ id: $.model.revokeTarget }),
						),
			Revoked: ($, { id }) =>
				$.evolve({
					revokeTarget: null,
					revoking: false,
					reveal: $.model.reveal?.id === id ? null : $.model.reveal,
				}),
			Failed: ($, { message, action }) =>
				action === "create"
					? $.evolve({ creating: false, createError: message })
					: $.evolve({ revoking: false, revokeError: message }),
			Retry: ($) =>
				valueOf($.queries.endpoints)?.more._tag === "Failed"
					? $.loadMore("endpoints")
					: $.run(ReloadIncomingEndpoints.make()),
			More: ($) => $.loadMore("endpoints"),
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
		},
		view: (
			h,
			{ source, version, reveal, creating, createError, revokeTarget, revoking, revokeError },
		) => {
			const page = valueOf(h.queries.endpoints)
			const url = valueOf(h.queries.api)
			const error = errorOf(h.queries.endpoints)
			const events = providerEvents(source)
			const navigate = (href: string) => Message.Navigate({ href })
			const displayUrl = (entry: typeof InboundEndpoint.Type, id: string) =>
				Field(h, { id, label: "Endpoint URL" }, (attrs) => [
					Input(h)
						.attrs({ ...attrs, readonly: "" })
						.value(endpointHref(entry, url)),
				])
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: "Integrations",
					description:
						"Receive events and Discord commands. Manage model keys and tool connections in Vaults.",
					actions: [
						actionLink(
							h,
							"/integrations?view=catalog",
							navigate("/integrations?view=catalog"),
							"default",
						).children("Browse catalog"),
						actionLink(h, "/vaults", navigate("/vaults"), "outline").children("Vaults"),
					],
				}),
				h.form
					.key(String(version))
					.attrs(sx(styles.card, styles.editor))
					.on("submit", ({ fields }) => Message.Create({ fields }))
					.children(
						h.fieldset
							.attrs(sx(styles.stack))
							.disabled(creating)
							.children(
								h.h2.attrs(sx(ui.label)).children("Add an incoming endpoint"),
								Field(h, { id: "incoming-source", label: "Source" }, (attrs) => [
									Select(h)
										.attrs(attrs)
										.value(source)
										.on("change", ({ value }) =>
											isSource(value) ? Message.SelectedSource({ type: value }) : undefined,
										)
										.children(
											Object.entries(sources).map(([type, name]) =>
												h.option.key(type).attr("value", type).children(name),
											),
										),
								]),
								Field(
									h,
									{
										id: "incoming-automation-id",
										label: "Automation ID",
										description: "Choose an automation or paste its ID.",
									},
									(attrs) => [
										Input(h).attrs({
											...attrs,
											name: "deployment_id",
											list: "incoming-automation-ids",
											required: "",
										}),
									],
								),
								h.datalist
									.attr("id", "incoming-automation-ids")
									.children(
										valueOf(h.queries.destination)?.map(({ id, name }) =>
											h.option.key(id).attr("value", id).children(name),
										),
									),
								events.length === 0
									? null
									: Field(h, { id: "incoming-event", label: "Event" }, (attrs) => [
											Select(h)
												.key(source)
												.attrs({ ...attrs, name: "event", required: "" })
												.children(
													events.map((event) =>
														h.option.key(event).attr("value", event).children(event),
													),
												),
										]),
								fieldConfigurations[source]?.map(([name, label]) =>
									Field(h, { id: `incoming-${name}`, label }, (attrs) => [
										Input(h)
											.key(name)
											.attrs({ ...attrs, name, required: "", autocomplete: "off" }),
									]),
								),
								createError === null ? null : Callout(h, "error", [createError]),
								Button(h, { type: "submit", size: "sm" }).children(
									creating ? "Creating…" : "Create endpoint",
								),
							),
					),
				reveal === null
					? null
					: h.section.attrs(sx(styles.card, styles.stack)).children(
							h.h2.attrs(sx(ui.label)).children(`${sources[reveal.type]} endpoint created`),
							displayUrl(reveal, "created-endpoint-url"),
							reveal.secret === null
								? null
								: Field(
										h,
										{
											id: "created-endpoint-secret",
											label: "Signing secret",
											description: "Copy this value to the sender before closing.",
										},
										(attrs) => [
											Input(h)
												.attrs({ ...attrs, readonly: "", autocomplete: "off", spellcheck: "false" })
												.value(reveal.secret === null ? "" : Redacted.value(reveal.secret)),
										],
									),
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.Clear())
								.children("Done"),
						),
				errorOf(h.queries.api) === undefined
					? null
					: Callout(h, "error", [
							"Use your public Checkfu API URL with the endpoint path shown here.",
						]),
				h.section.attrs({ "aria-label": "Incoming endpoints", ...sx(styles.stack) }).children(
					h.h2.attrs(sx(ui.label)).children("Incoming endpoints"),
					error === undefined
						? null
						: Callout(h, "error", [
								"Could not load incoming endpoints. ",
								Button(h, { variant: "outline", size: "sm" })
									.on("click", Message.Retry())
									.children("Retry"),
							]),
					page === undefined && error === undefined
						? h.p.attr("role", "status").children("Loading endpoints…")
						: null,
					page?.items.length === 0
						? h.p.attrs(sx(ui.hint)).children("No incoming endpoints.")
						: null,
					revokeError === null ? null : Callout(h, "error", [revokeError]),
					page?.items.map((binding) =>
						h.div
							.key(binding.id)
							.attrs(sx(styles.card, styles.stack))
							.children(
								h.div.attrs(sx(styles.row)).children(
									h.div.attrs(sx(ui.body)).children(
										h.strong.children(sources[binding.type]),
										binding.event === undefined ? "" : ` · ${binding.event}`,
										" · ",
										routeLink(h, automationHref(binding), navigate(automationHref(binding)))
											.attrs(sx(ui.underlined))
											.children("Automation"),
									),
									Button(h, { variant: "outline", size: "sm" })
										.disabled(revoking)
										.on("click", Message.RequestedRevoke({ id: binding.id }))
										.children("Revoke"),
								),
								displayUrl(binding, `${binding.id}-endpoint-url`),
								binding.source_account === undefined
									? null
									: h.p
											.attrs(sx(ui.codeSmall, ui.breakAnywhere, ui.muted))
											.children(binding.source_account),
								binding.type === "linear" || binding.type === "notion"
									? Setup(h, {
											key: binding.id,
											props: {
												id: binding.id,
												provider: binding.type,
												needsSecret: binding.needs_signing_secret === true,
											},
										})
									: null,
								revokeTarget === binding.id
									? Callout(h, "info", [
											h.p.children("Revoke this endpoint? It will stop accepting deliveries."),
											h.div
												.attrs(sx(styles.actions))
												.children(
													Button(h, { size: "sm", variant: "outline" })
														.disabled(revoking)
														.on("click", Message.CancelRevoke())
														.children("Cancel"),
													Button(h, { size: "sm", variant: "destructive" })
														.disabled(revoking)
														.on("click", Message.Revoke())
														.children("Revoke endpoint"),
												),
										])
									: null,
							),
					),
					page?.more._tag === "Failed" ? Callout(h, "error", [page.more.error.message]) : null,
					page === undefined || page.more._tag === "End"
						? null
						: Button(h, { size: "sm", variant: "outline" })
								.disabled(page.more._tag === "Loading")
								.on("click", Message.More())
								.children("More endpoints"),
				),
			)
		},
	})
	.pipe(
		Component.provide([
			ListIncomingEndpoints.layer,
			ReloadIncomingEndpoints.layer,
			ReadEndpointUrl.layer,
			EndpointAutomationChoices.layer,
			Create.layer,
			Revoke.layer,
		]),
	)
