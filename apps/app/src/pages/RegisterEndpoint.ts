import { pollRequest } from "@checkfu/integrations/polling"
import {
	activateRequest,
	activationConfirmationRequest,
	deactivateRequest,
	renewRequest,
	subscribeRequest,
	subscriptionAccountRequest,
	subscriptionEvent,
	subscriptionSecretRequest,
	subscriptionSetup,
	unsubscribeRequest,
} from "@checkfu/integrations/subscriptions"
import type { SubscriptionSetup } from "@checkfu/integrations/subscriptions"
import { webhookPoll } from "@checkfu/integrations/webhooks"
import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { InboundSubscriptionStatus, ListIncomingEndpoints } from "../effect-ui/InboundData.ts"
import { ListVaultCredentials } from "../effect-ui/VaultData.ts"
import type { Credential } from "../effect-ui/VaultData.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { registerBinding } from "../inbound-endpoints.ts"

const styles = stylex.create({ stack: { display: "grid", gap: space.sm } })
const Values = Schema.Record(Schema.String, Schema.String)
const Groups = Schema.Literals(["settings", "inputs"])
const Status = InboundSubscriptionStatus
const subscriptionCapabilities = {
	acknowledgeProvisioning: true,
	confirmActivation: true,
	retrieveSecret: true,
	deactivateBeforeRemoval: true,
	verifyActivationGet: true,
} as const
const Selection = Schema.Struct({
	credential: Schema.Struct({ vault_id: Schema.String, credential_id: Schema.String }),
	events: Schema.Array(Schema.String),
	inputs: Values,
	settings: Values,
})
const Message = UiSchema.TaggedEnum({
	Open: {},
	Vault: { value: Schema.String },
	Credential: { value: Schema.String },
	Event: { value: Schema.String },
	Field: { group: Groups, id: Schema.String, value: Schema.String },
	MoreVaults: {},
	MoreCredentials: {},
	Submit: {},
	Registered: { status: Status },
	Failed: { message: Schema.String },
})
type Message = typeof Message.Type

class Register extends Command.Service<Register>()("dashboard/RegisterInboundEndpoint", {
	args: { id: Schema.String, input: Selection },
	success: Message,
	invalidates: () => [ListIncomingEndpoints.entry({})],
}) {
	static readonly layer = this.toLayer(({ id, input }) =>
		Effect.promise(async (signal) => {
			try {
				const binding = await registerBinding(id, input, signal)
				return Message.Registered({ status: binding.subscription ?? "uncertain" })
			} catch (error) {
				return Message.Failed({ message: errorMessage(error) })
			}
		}),
	)
}

const setupFor = ({
	source,
	event,
	account,
}: {
	readonly source: string
	readonly event?: string
	readonly account?: string
}) => {
	const setup = subscriptionSetup(source, subscriptionCapabilities)
	return setup === null ||
		setup.send === null ||
		(event !== undefined && subscriptionEvent(source, event, subscriptionCapabilities) === null) ||
		(account !== undefined && setup.accountInput === undefined) ||
		(setup.expires && !setup.canRenew) ||
		!setup.canRemove ||
		(setup.secret === "held" && (account === undefined || setup.accountInput === undefined)) ||
		(setup.secret === "retrieved" && setup.canActivate !== true) ||
		setup.settings.some(({ secret }) => secret === true)
		? null
		: setup
}

const preparedFor = (
	{
		id,
		source,
		receiver,
	}: { readonly id: string; readonly source: string; readonly receiver: string },
	setup: SubscriptionSetup,
	model: {
		readonly event: string
		readonly inputs: typeof Values.Type
		readonly settings: typeof Values.Type
	},
) => {
	const { event, inputs, settings } = model
	const values = {
		inputs: setup.endpointInput === undefined ? inputs : { ...inputs, [setup.endpointInput]: id },
		settings,
	}
	try {
		const preflight = subscriptionAccountRequest(source, values)
		// This preview only derives destinations. The Vault verifies the account before dispatch.
		const { request } = subscribeRequest(
			source,
			{
				...values,
				url: receiver,
				events: event === "" ? [] : [event],
				...(setup.secret === "supplied" ? { secret: "setup-preview" } : {}),
			},
			preflight?.expectedAccount,
		)
		const binding = { ...values, id: "setup-preview" }
		const wake = webhookPoll(source, binding)
		const readEvents =
			wake === null
				? null
				: pollRequest(source, wake.poll, {
						inputs: wake.inputs,
						settings,
						cursor: null,
						nowMs: 0,
					})
		const deactivation =
			setup.requiresDeactivation === true ? deactivateRequest(source, binding) : null
		// The placeholder ID is used only to preview both cleanup destinations.
		const removal = unsubscribeRequest(source, binding, deactivation === null ? undefined : binding)
		const renewal = setup.expires ? renewRequest(source, binding) : null
		const activation = setup.canActivate === true ? activateRequest(source, binding) : null
		const confirmation =
			setup.requiresActivationConfirmation === true
				? activationConfirmationRequest(source, binding)
				: null
		const secretLookup =
			setup.secret === "retrieved" ? subscriptionSecretRequest(source, binding) : null
		return removal === null ||
			(setup.requiresDeactivation === true && deactivation === null) ||
			(setup.secret === "retrieved" && secretLookup === null) ||
			(setup.expires && renewal === null) ||
			(setup.canActivate === true && activation === null) ||
			(setup.requiresActivationConfirmation === true && confirmation === null)
			? null
			: [
					request.url,
					...(readEvents === null ? [] : [readEvents.url]),
					...(secretLookup === null ? [] : [secretLookup.url]),
					...(deactivation === null ? [] : [deactivation.url]),
					removal.url,
					...(preflight === null ? [] : [preflight.request.url]),
					...(renewal === null ? [] : [renewal.url]),
					...(activation === null ? [] : [activation.url]),
					...(confirmation === null ? [] : [confirmation.url]),
				]
	} catch {
		return null
	}
}

const matchingCredentials = (
	credentials: ReadonlyArray<Credential>,
	prepared: NonNullable<ReturnType<typeof preparedFor>>,
	expected: SubscriptionSetup["send"],
) => {
	if (expected === null) {
		return []
	}
	return credentials.filter(
		({ archived_at, custody, oauth, environmentVariable, auth: { scope, send } }) => {
			if (
				archived_at !== null ||
				custody !== "held" ||
				oauth ||
				environmentVariable !== undefined ||
				!prepared.every((destination) => matchesBinding(scope, destination))
			) {
				return false
			}
			if ("header" in expected && send.type === "header") {
				return (
					expected.headers === undefined &&
					expected.header.toLowerCase() === send.name.toLowerCase() &&
					expected.value === send.value
				)
			}
			if ("path" in expected && send.type === "path_prefix") {
				return expected.path.replaceAll(/\{[a-zA-Z][a-zA-Z0-9_]*\}/gu, "{token}") === send.prefix
			}
			if ("query" in expected && send.type === "query") {
				return expected.query === send.name
			}
			return (
				"basic" in expected &&
				send.type === "basic" &&
				expected.basic.username === send.username &&
				expected.basic.password === send.password
			)
		},
	)
}

const labelFor = {
	registering: "Registration is in progress.",
	registered: "Vendor subscription registered.",
	uncertain: "Registration outcome is unknown. Check the subscription in the vendor’s settings.",
} as const

export const RegisterEndpoint = Html.component({
	name: "RegisterEndpoint",
	props: Schema.Struct({
		id: Schema.String,
		source: Schema.String,
		receiver: Schema.String,
		event: Schema.optionalKey(Schema.String),
		account: Schema.optionalKey(Schema.String),
		signingSecretReady: Schema.optionalKey(Schema.Boolean),
		subscription: Schema.optionalKey(Status),
	}),
	model: Schema.Struct({
		open: Schema.Boolean,
		pending: Schema.Boolean,
		status: Schema.NullOr(Status),
		error: Schema.NullOr(Schema.String),
		vault: Schema.String,
		credential: Schema.String,
		event: Schema.String,
		settings: Values,
		inputs: Values,
	}),
	message: Message,
	restore: false,
	queries: {
		vaults: {
			query: ListWorkspaceItems,
			args: ({ model }) => (model.open ? { kind: "vaults" as const } : undefined),
		},
		credentials: {
			query: ListVaultCredentials,
			args: ({ model }) => (model.vault === "" ? undefined : { vaultId: model.vault }),
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => {
			const setup = setupFor(props)
			return {
				open: false,
				pending: false,
				status: null,
				error: null,
				vault: "",
				credential: "",
				event:
					props.event === undefined
						? ""
						: (subscriptionEvent(props.source, props.event, subscriptionCapabilities) ?? ""),
				settings: Object.fromEntries(
					(setup?.settings ?? []).flatMap(({ id, default: value }) =>
						value === undefined ? [] : [[id, value]],
					),
				),
				inputs:
					props.account === undefined || setup?.accountInput === undefined
						? {}
						: { [setup.accountInput]: props.account },
			}
		},
		update: {
			Open: ($) => $.evolve({ open: true }),
			Vault: ($, { value }) => $.evolve({ vault: value, credential: "" }),
			Credential: ($, { value }) => $.evolve({ credential: value }),
			Event: ($, { value }) => $.evolve({ event: value, credential: "" }),
			Field: ($, { group, id, value }) =>
				$.evolve({ [group]: { ...$.model[group], [id]: value }, credential: "" }),
			MoreVaults: ($) => $.loadMore("vaults"),
			MoreCredentials: ($) => $.loadMore("credentials"),
			Submit: ($) => {
				const { model, props, queries } = $
				const setup = setupFor(props)
				const prepared = setup === null ? null : preparedFor(props, setup, model)
				const credentials = valueOf(queries.credentials)?.items ?? []
				if (
					model.pending ||
					model.status !== null ||
					props.subscription !== undefined ||
					model.vault === "" ||
					setup === null ||
					(setup.secret === "held" && props.signingSecretReady !== true) ||
					prepared === null ||
					!matchingCredentials(credentials, prepared, setup.send).some(
						({ id }) => id === model.credential,
					)
				) {
					return model
				}
				const { vault, credential, event, settings, inputs } = model
				return $.evolve({ pending: true, error: null }).run(
					Register.make({
						id: props.id,
						input: {
							credential: { vault_id: vault, credential_id: credential },
							events: event === "" ? [] : [event],
							settings,
							inputs,
						},
					}),
				)
			},
			Registered: ($, { status }) => $.evolve({ pending: false, open: false, status }),
			Failed: ($, { message }) => $.evolve({ pending: false, error: message }),
		},
		view: (h, model) => {
			const { props, queries } = h
			const status = props.subscription ?? model.status
			const setup = setupFor(props)
			if (status !== null) {
				return h.p.attrs(sx(ui.hint)).attr("role", "status").children(labelFor[status])
			}
			if (setup === null || (setup.secret === "held" && props.signingSecretReady !== true)) {
				return h.span.attr("hidden", "").children()
			}
			if (!model.open) {
				return Button(h, { size: "sm", variant: "outline" })
					.on("click", Message.Open())
					.children("Set up with Vault")
			}
			const vaults = valueOf(queries.vaults)
			const credentials = valueOf(queries.credentials)
			const prepared = preparedFor(props, setup, model)
			const eligible =
				prepared === null ? [] : matchingCredentials(credentials?.items ?? [], prepared, setup.send)
			const select = (
				key: string,
				label: string,
				value: string,
				options: ReadonlyArray<readonly [string, string]>,
				change: (input: { readonly value: string }) => Message,
			) =>
				Field(h, { id: `${props.id}-${key}`, label }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(value)
						.disabled(model.pending)
						.on("change", change)
						.children(
							h.option.attr("value", "").children(`Choose ${label.toLowerCase()}`),
							options.map(([id, text]) => h.option.key(id).attr("value", id).children(text)),
						),
				])
			const error =
				model.error ?? errorOf(queries.vaults)?.message ?? errorOf(queries.credentials)?.message
			return h.form
				.attrs(sx(styles.stack))
				.on("submit", () => Message.Submit())
				.children(
					props.event !== undefined || setup.events.length === 0
						? null
						: select(
								"register-event",
								"Vendor event",
								model.event,
								setup.events.map((event) => [event, event]),
								Message.Event,
							),
					(["settings", "inputs"] as const).flatMap((group) =>
						setup[group]
							.filter(({ id }) => group !== "inputs" || id !== setup.endpointInput)
							.map((field) =>
								Field(
									h,
									{
										id: `${props.id}-${group}-${field.id}`,
										label: field.label,
										...(field.help === undefined ? {} : { description: field.help }),
									},
									(attrs) => [
										Input(h)
											.attrs({
												...attrs,
												...(group === "inputs" &&
												field.id === setup.accountInput &&
												props.account !== undefined
													? { readonly: "" as const }
													: {}),
											})
											.value(model[group][field.id] ?? "")
											.disabled(model.pending)
											.on("input", ({ value }) => Message.Field({ group, id: field.id, value })),
									],
								),
							),
					),
					select(
						"register-vault",
						"Vault",
						model.vault,
						(vaults?.items ?? [])
							.filter(({ archived }) => !archived)
							.map(({ id, name }) => [id, name]),
						Message.Vault,
					),
					vaults === undefined || vaults.more._tag === "End"
						? null
						: Button(h, { type: "button", size: "sm", variant: "outline" })
								.disabled(vaults.more._tag === "Loading")
								.on("click", Message.MoreVaults())
								.children("Load more Vaults"),
					model.vault === "" || prepared === null
						? null
						: select(
								"register-credential",
								"Credential",
								model.credential,
								eligible.map(({ id, display_name }) => [id, display_name ?? id]),
								Message.Credential,
							),
					credentials === undefined || credentials.more._tag === "End"
						? null
						: Button(h, { type: "button", size: "sm", variant: "outline" })
								.disabled(credentials.more._tag === "Loading")
								.on("click", Message.MoreCredentials())
								.children("Load more credentials"),
					prepared !== null && credentials !== undefined && eligible.length === 0
						? h.p
								.attrs(sx(ui.hint))
								.children(
									"This Vault has no available credential scoped to the registration and removal requests.",
								)
						: null,
					error === null || error === undefined ? null : Callout(h, "error", [error]),
					Button(h, { type: "submit", size: "sm" })
						.disabled(model.pending || !eligible.some(({ id }) => id === model.credential))
						.children(model.pending ? "Registering…" : "Register webhook"),
				)
		},
	})
	.pipe(Component.provide([ListWorkspaceItems.layer, ListVaultCredentials.layer, Register.layer]))
