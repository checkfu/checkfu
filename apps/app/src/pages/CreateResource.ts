import { vaultWrites, memoryStoreWrites } from "../resource-writes-api.ts"
import { PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { ApiError, errorMessage, isSignedOut, newIdempotencyKey } from "../api.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { mcpConnector } from "../mcp-connectors.ts"
import { signInSearch } from "../return-to.ts"

const styles = stylex.create({
	root: { display: "contents" },
	form: { maxWidth: "42rem" },
	fields: { display: "flex", flexDirection: "column", rowGap: space.xl, minWidth: 0 },
	submit: { alignSelf: "flex-start" },
})

export const ResourceKind = Schema.Literals(["vaults", "memory-stores"])
export type ResourceKind = typeof ResourceKind.Type
const Submission = Schema.Struct({
	kind: ResourceKind,
	name: Schema.String,
	description: Schema.String,
	key: Schema.String,
})

const CreateResourceMessage = UiSchema.TaggedEnum({
	ClickedLink: { href: Schema.String },
	ChangedName: { value: Schema.String },
	ChangedDescription: { value: Schema.String },
	SubmittedResource: {},
	SucceededStoreResource: { id: Schema.String },
	FailedStoreResource: { message: Schema.String, submission: Schema.NullOr(Submission) },
	LostSession: { uncertain: Schema.Boolean },
})

const Events = UiSchema.TaggedEnum({ ChangedCreate: { pending: Schema.Boolean } })

class StoreResource extends Command.Service<StoreResource>()("dashboard/StoreResource", {
	args: {
		kind: ResourceKind,
		name: Schema.String,
		description: Schema.String,
		previous: Schema.NullOr(Submission),
	},
	success: CreateResourceMessage,
}) {
	static readonly layer = this.toLayer(({ kind, name, description, previous }) =>
		Effect.promise(async () => {
			const prior = previous?.kind === kind ? previous : null
			const key =
				prior?.name === name && prior.description === description ? prior.key : newIdempotencyKey()
			try {
				const resource =
					kind === "vaults"
						? await vaultWrites.create({ display_name: name }, key)
						: await memoryStoreWrites.create({ name, description }, key)
				return CreateResourceMessage.SucceededStoreResource({ id: resource.id })
			} catch (error) {
				if (isSignedOut(error)) {
					return CreateResourceMessage.LostSession({ uncertain: prior !== null })
				}
				const status = error instanceof ApiError ? error.status : 0
				return CreateResourceMessage.FailedStoreResource({
					message: errorMessage(error),
					submission: status === 0 || status >= 500 ? { kind, name, description, key } : prior,
				})
			}
		}),
	)
}

const copy = {
	vaults: {
		title: "New vault",
		section: "Vaults",
		nameHelp: "For example, Research team. You can add credentials after creating the vault.",
		submit: "Create vault",
	},
	"memory-stores": {
		title: "New memory store",
		section: "Memory",
		nameHelp: "The agent sees this name.",
		submit: "Create store",
	},
} as const

function resourceHref(
	kind: ResourceKind,
	id: string,
	connector: string | undefined,
	server: string | undefined,
) {
	const path = `/${kind}/${encodeURIComponent(id)}`
	return kind === "vaults" && (mcpConnector(connector) !== undefined || server !== undefined)
		? hrefWith(path, { connector, server }) + "#vault-credentials"
		: path
}

export const CreateResource = Html.component({
	name: "CreateResource",
	props: Schema.Struct({
		kind: ResourceKind,
		connector: Schema.optionalKey(Schema.String),
		server: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Struct({
		name: Schema.String,
		description: Schema.String,
		saving: Schema.Boolean,
		previous: Schema.NullOr(Submission),
		error: Schema.NullOr(Schema.String),
		requiresSignIn: Schema.Boolean,
	}),
	message: CreateResourceMessage,
	events: Events,
	restore: false,
})
	.make({
		init: () => ({
			name: "",
			description: "",
			saving: false,
			previous: null,
			error: null,
			requiresSignIn: false,
		}),
		update: {
			ClickedLink: ($, { href }) => $.run(Navigate.make({ href })),
			ChangedName: ($, { value }) => $.evolve({ name: value }),
			ChangedDescription: ($, { value }) => $.evolve({ description: value }),
			SubmittedResource: ($) => {
				const { saving, name, description, previous } = $.model
				if (saving || name.trim() === "") {
					return $.model
				}
				return $.evolve({ saving: true, error: null, requiresSignIn: false })
					.emit(Events.ChangedCreate({ pending: true }))
					.run(StoreResource.make({ kind: $.props.kind, name: name.trim(), description, previous }))
			},
			SucceededStoreResource: ($, { id }) =>
				$.evolve({ previous: null, saving: false }).run(
					Navigate.make({
						href: resourceHref($.props.kind, id, $.props.connector, $.props.server),
					}),
				),
			FailedStoreResource: ($, { message, submission }) => {
				const failed = $.evolve({ previous: submission, saving: false, error: message })
				return submission === null ? failed.emit(Events.ChangedCreate({ pending: false })) : failed
			},
			LostSession: ($, { uncertain }) =>
				uncertain
					? $.evolve({ saving: false, requiresSignIn: true })
					: $.evolve({ saving: false }).run(
							Navigate.make({
								href: hrefWith(
									"/sign-in",
									signInSearch(
										hrefWith(`/${$.props.kind}/new`, {
											connector: $.props.connector,
											server: $.props.server,
										}),
									),
								),
								replace: true,
							}),
						),
		},
		view: (h, { name, description, saving, error, requiresSignIn }) => {
			const { kind, connector } = h.props
			const text = copy[kind]
			const href = hrefWith(`/${kind}`, { connector })
			const blocked = saving
			const signInLink = () =>
				h.a
					.attrs({
						href: "/sign-in",
						rel: "noopener noreferrer",
						target: "_blank",
						...sx(ui.underlined),
					})
					.children("Sign in (new tab)")
			return h.div.attrs(sx(styles.root)).children(
				PageHeader(h, {
					title: text.title,
					breadcrumb: [
						routeLink(h, href, CreateResourceMessage.ClickedLink({ href })).children(text.section),
					],
				}),
				h.form
					.attrs(sx(styles.form))
					.on("submit", CreateResourceMessage.SubmittedResource())
					.children(
						h.fieldset
							.attrs(sx(styles.fields))
							.disabled(blocked)
							.children(
								Field(
									h,
									{ id: "resource-name", label: "Name", description: text.nameHelp },
									(attrs) => [
										Input(h)
											.attrs({ ...attrs, required: "" })
											.value(name)
											.on("input", ({ value }) => CreateResourceMessage.ChangedName({ value })),
									],
								),
								kind === "vaults"
									? null
									: Field(
											h,
											{
												id: "resource-description",
												label: "Description",
												description: "What the store holds. The agent sees this too.",
											},
											(attrs) => [
												Input(h)
													.attrs(attrs)
													.value(description)
													.on("input", ({ value }) =>
														CreateResourceMessage.ChangedDescription({ value }),
													),
											],
										),
								requiresSignIn
									? Callout(h, "error", [
											"Sign in again, then return here to finish creating. ",
											signInLink(),
										])
									: error === null
										? null
										: Callout(h, "error", [error]),
								Button(h, { type: "submit", style: styles.submit })
									.disabled(blocked || (kind === "vaults" && name.trim() === ""))
									.children(text.submit),
							),
					),
			)
		},
	})
	.pipe(Component.provide([StoreResource.layer]))
