import { catalogByKind } from "@checkfu/integrations/catalog"
import { pollRequest, pollSetups } from "@checkfu/integrations/polling"
import type { FormField } from "@checkfu/integrations/validate"
import { automationWrites } from "../resource-writes-api.ts"
import {
	AUTOMATION_PLATFORM_EVENTS,
	AutomationPlatformTrigger,
	AutomationPlatformTriggers as Triggers,
	AutomationTriggerDedupe,
} from "@checkfu/sdk/AutomationTriggers"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { AutomationPolling } from "@checkfu/sdk/AutomationPolling"
import type { AutomationCatalogPolling } from "@checkfu/sdk/AutomationPolling"
import { matchesBinding } from "@checkfu/sdk/CredentialTargetUrl"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Layer, Option, Schema } from "effect"
import { errorMessage } from "../api.ts"
import { GetAutomation } from "../effect-ui/AutomationReads.ts"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ListVaultCredentials } from "../effect-ui/VaultData.ts"
import { ListWorkspaceItems } from "../effect-ui/WorkspaceData.ts"

const EventName = AutomationPlatformTrigger.fields.event
const TriggerState = Schema.Struct({
	revision: Schema.Int,
	triggers: Triggers,
	polling: Schema.NullOr(AutomationPolling),
})
const SaveInput = Schema.Struct({ id: Schema.String, ...TriggerState.fields })
const PollField = Schema.Literals(["url", "interval", "cursor", "vault", "credential"])
const PollDraft = Schema.Struct({
	url: Schema.String,
	interval: Schema.String,
	cursor: Schema.String,
	vault: Schema.String,
	credential: Schema.String,
})
const pollDraftOf = (poll: AutomationPolling | null): typeof PollDraft.Type => ({
	url: poll !== null && "url" in poll ? poll.url : "",
	interval: String(poll?.every_seconds ?? 60),
	cursor: poll !== null && "url" in poll ? (poll.cursor_parameter ?? "") : "",
	vault: poll !== null && "url" in poll ? (poll.credential?.vault_id ?? "") : "",
	credential: poll !== null && "url" in poll ? (poll.credential?.credential_id ?? "") : "",
})
const decodePoll = Schema.decodeUnknownOption(AutomationPolling)
const pollingOf = ({ url, interval, cursor, vault, credential }: typeof PollDraft.Type) =>
	url.trim() === ""
		? Option.some(null)
		: decodePoll({
				url: url.trim(),
				every_seconds: Number(interval),
				...(cursor.trim() === "" ? {} : { cursor_parameter: cursor.trim() }),
				...(vault.trim() === "" && credential.trim() === ""
					? {}
					: { credential: { vault_id: vault.trim(), credential_id: credential.trim() } }),
			})
const Fields = Schema.Record(Schema.String, Schema.String)
const CatalogDraft = Schema.Struct({
	source: Schema.String,
	poll: Schema.String,
	settings: Fields,
	inputs: Fields,
	vault: Schema.String,
	credential: Schema.String,
})
type CatalogDraft = typeof CatalogDraft.Type
const argumentGroups = Schema.Literals(["settings", "inputs"])
const catalogServices = catalogByKind.trigger.filter(({ capabilities }) =>
	capabilities.some(({ surface, supported }) => surface === "poll" && supported),
)
const emptyCatalogDraft = (source: string): CatalogDraft => ({
	source,
	poll: "",
	settings: {},
	inputs: {},
	vault: "",
	credential: "",
})
const draftOf = (poll: typeof AutomationCatalogPolling.Type): CatalogDraft => ({
	source: poll.source,
	poll: poll.poll,
	settings: poll.settings ?? {},
	inputs: poll.inputs ?? {},
	vault: poll.credential.vault_id,
	credential: poll.credential.credential_id,
})
const initialCatalogDraft = (polling: AutomationPolling | null, source?: string) => {
	if (polling !== null && "kind" in polling) {
		return draftOf(polling)
	}
	return polling === null && source !== undefined && catalogServices.some(({ id }) => id === source)
		? emptyCatalogDraft(source)
		: null
}
const supplied = (values: Record<string, string>) =>
	Object.fromEntries(
		Object.entries(values).flatMap(([key, value]) => {
			const trimmed = value.trim()
			return trimmed === "" ? [] : [[key, trimmed]]
		}),
	)
const pollTarget = (draft: CatalogDraft) => {
	try {
		return pollRequest(draft.source, draft.poll, {
			settings: supplied(draft.settings),
			inputs: supplied(draft.inputs),
			cursor: null,
			nowMs: 0,
		}).url
	} catch {
		return undefined
	}
}
const catalogPollingOf = (draft: CatalogDraft, interval: string) => {
	if (pollTarget(draft) === undefined) {
		return Option.none()
	}
	const settings = supplied(draft.settings)
	const inputs = supplied(draft.inputs)
	return decodePoll({
		kind: "catalog",
		source: draft.source,
		poll: draft.poll,
		every_seconds: Number(interval),
		...(Object.keys(settings).length === 0 ? {} : { settings }),
		...(Object.keys(inputs).length === 0 ? {} : { inputs }),
		credential: { vault_id: draft.vault, credential_id: draft.credential },
	})
}
const Message = UiSchema.TaggedEnum({
	Cancel: {},
	Event: { value: Schema.String },
	Dedupe: { value: Schema.String },
	Poll: { field: PollField, value: Schema.String },
	RemoveCatalogPoll: {},
	CatalogSource: { value: Schema.String },
	CatalogRecipe: { value: Schema.String },
	CatalogArgument: { group: argumentGroups, name: Schema.String, value: Schema.String },
	CatalogVault: { value: Schema.String },
	CatalogCredential: { value: Schema.String },
	MoreVaults: {},
	MoreCredentials: {},
	Add: {},
	Remove: { event: EventName },
	Save: {},
	Saved: { state: TriggerState },
	SaveFailed: { error: Schema.String },
})

class SaveTriggers extends Command.Service<SaveTriggers>()("dashboard/SaveAutomationTriggers", {
	args: SaveInput,
	success: Message,
	invalidates: ({ id }) => [GetAutomation.entry({ id })],
}) {
	static readonly layer = this.toLayer(({ id, revision, triggers, polling }) =>
		Effect.promise(async () => {
			try {
				const saved = await automationWrites.update(id, {
					revision,
					platform_triggers: triggers,
					polling,
				})
				if (saved.revision === undefined) {
					return Message.SaveFailed({ error: "Reload the Automation to see its saved triggers." })
				}
				return Message.Saved({
					state: {
						revision: saved.revision,
						triggers: saved.platform_triggers ?? [],
						polling: saved.polling ?? null,
					},
				})
			} catch (error) {
				return Message.SaveFailed({ error: errorMessage(error) })
			}
		}),
	)
}

const decodeEvent = Schema.decodeUnknownOption(EventName)
const isDedupe = Schema.is(AutomationTriggerDedupe)

const Events = UiSchema.TaggedEnum({ Closed: {}, Saved: { state: TriggerState } })
export const AutomationTriggerEditor = Html.component({
	name: "AutomationTriggerEditor",
	props: Schema.Struct({ ...SaveInput.fields, pollSource: Schema.optionalKey(Schema.String) }),
	model: Schema.Struct({
		revision: Schema.Int,
		triggers: Triggers,
		polling: PollDraft,
		catalog: Schema.NullOr(CatalogDraft),
		event: Schema.NullOr(EventName),
		dedupe: Schema.String,
		pending: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		vaults: {
			query: ListWorkspaceItems,
			args: ({ model }) => (model.catalog === null ? undefined : { kind: "vaults" as const }),
		},
		credentials: {
			query: ListVaultCredentials,
			args: ({ model }) => {
				const vaultId = model.catalog?.vault
				return vaultId === undefined || vaultId === "" ? undefined : { vaultId }
			},
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => ({
			revision: props.revision,
			triggers: props.triggers,
			polling: pollDraftOf(props.polling),
			catalog: initialCatalogDraft(props.polling, props.pollSource),
			event: null,
			dedupe: "",
			pending: false,
			error: null,
		}),
		update: {
			Cancel: ($) => $.emit(Events.Closed()),
			Event: ($, { value }) =>
				$.evolve({ event: Option.getOrNull(decodeEvent(value)), error: null }),
			Dedupe: ($, { value }) => $.evolve({ dedupe: value }),
			Poll: ($, { field, value }) =>
				$.evolve({ polling: { ...$.model.polling, [field]: value }, error: null }),
			CatalogSource: ($, { value: source }) =>
				$.evolve({
					catalog: source === "" ? null : emptyCatalogDraft(source),
					error: null,
				}),
			CatalogRecipe: ($, { value: poll }) => {
				const { catalog } = $.model
				return catalog === null
					? $.model
					: $.evolve({
							catalog: { ...catalog, poll, settings: {}, inputs: {}, credential: "" },
							error: null,
						})
			},
			CatalogArgument: ($, { group, name, value }) => {
				const { catalog } = $.model
				return catalog === null
					? $.model
					: $.evolve({
							catalog: {
								...catalog,
								[group]: { ...catalog[group], [name]: value },
								credential: "",
							},
							error: null,
						})
			},
			CatalogVault: ($, { value: vault }) => {
				const { catalog } = $.model
				return catalog === null
					? $.model
					: $.evolve({ catalog: { ...catalog, vault, credential: "" }, error: null })
			},
			CatalogCredential: ($, { value: credential }) => {
				const { catalog } = $.model
				return catalog === null
					? $.model
					: $.evolve({ catalog: { ...catalog, credential }, error: null })
			},
			MoreVaults: ($) => $.loadMore("vaults"),
			MoreCredentials: ($) => $.loadMore("credentials"),
			RemoveCatalogPoll: ($) =>
				$.evolve({ polling: pollDraftOf(null), catalog: null, error: null }),
			Add: ($) => {
				const { event, triggers } = $.model
				const dedupe = $.model.dedupe.trim()
				if (event === null || triggers.some((trigger) => trigger.event === event)) {
					return $.model
				}
				if (dedupe !== "" && !isDedupe(dedupe)) {
					return $.evolve({ error: "Use a payload field such as {{trigger.body.resource.id}}." })
				}
				return $.evolve({
					triggers: [...triggers, { event, ...(dedupe === "" ? {} : { dedupe }) }],
					event: null,
					dedupe: "",
					error: null,
				})
			},
			Remove: ($, { event }) =>
				$.evolve({ triggers: $.model.triggers.filter((trigger) => trigger.event !== event) }),
			Save: ($) => {
				const { pending, revision, triggers, catalog } = $.model
				if (pending) {
					return $.model
				}
				const polling =
					catalog === null
						? pollingOf($.model.polling)
						: catalogPollingOf(catalog, $.model.polling.interval)
				if (Option.isNone(polling)) {
					return $.evolve({
						error:
							catalog === null
								? "Check the polling URL, interval, cursor parameter, and credential IDs."
								: "Choose a poll, complete its setup, and select a scoped credential. Use an interval from 60 to 86400 seconds.",
					})
				}
				return $.evolve({ pending: true, error: null }).run(
					SaveTriggers.make({ id: $.props.id, revision, triggers, polling: polling.value }),
				)
			},
			Saved: ($, { state }) => $.emit(Events.Saved({ state })),
			SaveFailed: ($, { error }) => $.evolve({ pending: false, error }),
		},
		view: (h, model) => {
			const { triggers } = model
			const pollField = (field: typeof PollField.Type, label: string, description?: string) =>
				Field(
					h,
					{ id: `poll-${field}`, label, ...(description === undefined ? {} : { description }) },
					(attrs) => [
						Input(h)
							.attrs(attrs)
							.value(model.polling[field])
							.disabled(model.pending)
							.on("input", ({ value }) => Message.Poll({ field, value })),
					],
				)
			const { catalog } = model
			const recipes = catalog === null ? [] : pollSetups(catalog.source)
			const recipe = recipes.find(({ id }) => id === catalog?.poll)
			const target = catalog === null ? undefined : pollTarget(catalog)
			const vaults = valueOf(h.queries.vaults)
			const credentials = valueOf(h.queries.credentials)
			const vaultChoices = vaults?.items.filter(({ archived }) => !archived) ?? []
			const eligibleCredentials =
				target === undefined
					? []
					: (credentials?.items.filter(
							({ archived_at, custody, auth: { scope } }) =>
								archived_at === null &&
								custody === "held" &&
								scope.match === "prefix" &&
								matchesBinding(scope, target),
						) ?? [])
			const choices = (
				id: string,
				label: string,
				value: string,
				placeholder: string,
				options: ReadonlyArray<readonly [string, string]>,
				change: (event: { readonly value: string }) => typeof Message.Type,
			) =>
				Field(h, { id, label }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(value)
						.disabled(model.pending)
						.on("change", change)
						.children(
							h.option.attr("value", "").children(placeholder),
							options.map(([key, name]) => h.option.key(key).attr("value", key).children(name)),
						),
				])
			const argument = (draft: CatalogDraft, group: typeof argumentGroups.Type, field: FormField) =>
				Field(
					h,
					{
						id: `poll-${group === "inputs" ? "input" : "setting"}-${field.id}`,
						label: field.label,
						...(field.help === undefined ? {} : { description: field.help }),
					},
					(attrs) => [
						Input(h)
							.attrs(attrs)
							.attr("placeholder", field.placeholder)
							.attr("pattern", field.pattern)
							.value(draft[group][field.id] ?? "")
							.disabled(model.pending)
							.on("input", ({ value }) =>
								Message.CatalogArgument({ group, name: field.id, value }),
							),
					],
				)
			const catalogFields = (draft: CatalogDraft) =>
				h.div.children(
					choices(
						"poll-recipe",
						"Polling recipe",
						draft.poll,
						"Choose a recipe",
						recipes.map(({ id, summary }) => [id, summary]),
						Message.CatalogRecipe,
					),
					recipe?.settings.map((field) => argument(draft, "settings", field)) ?? null,
					recipe?.inputs.map((field) => argument(draft, "inputs", field)) ?? null,
					choices(
						"poll-vault",
						"Polling Vault",
						draft.vault,
						"Choose a Vault",
						[
							...vaultChoices.map(({ id, name }) => [id, name] as const),
							...(draft.vault !== "" && !vaultChoices.some(({ id }) => id === draft.vault)
								? [[draft.vault, "Current Vault"] as const]
								: []),
						],
						Message.CatalogVault,
					),
					choices(
						"poll-credential",
						"Polling credential",
						draft.credential,
						"Choose a credential",
						[
							...eligibleCredentials.map(
								({ id, display_name }) => [id, display_name ?? id] as const,
							),
							...(draft.credential !== "" &&
							!eligibleCredentials.some(({ id }) => id === draft.credential)
								? [[draft.credential, "Current credential"] as const]
								: []),
						],
						Message.CatalogCredential,
					),
					errorOf(h.queries.vaults)?.message ??
						errorOf(h.queries.credentials)?.message ??
						(draft.vault !== "" && credentials !== undefined && eligibleCredentials.length === 0
							? "No held credentials in this Vault cover the poll endpoint."
							: null),
					vaults !== undefined && vaults.more._tag !== "End"
						? Button(h, { variant: "outline", size: "sm" })
								.disabled(model.pending || h.queries.vaults.waiting)
								.on("click", Message.MoreVaults())
								.children("Load more Vaults")
						: null,
					credentials !== undefined && credentials.more._tag !== "End"
						? Button(h, { variant: "outline", size: "sm" })
								.disabled(model.pending || h.queries.credentials.waiting)
								.on("click", Message.MoreCredentials())
								.children("Load more credentials")
						: null,
					Button(h, { variant: "outline" })
						.disabled(model.pending)
						.on("click", Message.RemoveCatalogPoll())
						.children("Remove catalog poll"),
				)
			return h.div.children(
				h.h3
					.attrs({ tabindex: "-1", ...sx(ui.label) })
					.onMount(FocusOnMount({ enabled: true, onlyWhenUnfocused: true }))
					.children("Platform events"),
				triggers.length === 0
					? h.p.attrs(sx(ui.hint)).children("No platform events are configured.")
					: h.ul.children(
							triggers.map(({ event, dedupe }) =>
								h.li
									.key(event)
									.children(
										h.code.attrs(sx(ui.code)).children(event),
										dedupe === undefined
											? null
											: [" ", h.code.attrs(sx(ui.muted)).children(dedupe)],
										Button(h, { size: "sm", variant: "outline" })
											.disabled(model.pending)
											.on("click", Message.Remove({ event }))
											.children("Remove"),
									),
							),
						),
				Field(h, { id: "platform-event", label: "Event" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(model.event ?? "")
						.disabled(model.pending)
						.on("change", ({ value }) => Message.Event({ value }))
						.children(
							h.option.attr("value", "").children("Choose an event"),
							AUTOMATION_PLATFORM_EVENTS.filter(
								(event) => !triggers.some((trigger) => trigger.event === event),
							).map((event) => h.option.key(event).attr("value", event).children(event)),
						),
				]),
				Field(
					h,
					{ id: "platform-event-dedupe", label: "Deduplication field (optional)" },
					(attrs) => [
						Input(h)
							.attrs(attrs)
							.value(model.dedupe)
							.disabled(model.pending)
							.on("input", ({ value }) => Message.Dedupe({ value })),
					],
				),
				h.h3.attrs(sx(ui.label)).children("Polling"),
				choices(
					"poll-source",
					"Polling source",
					catalog?.source ?? "",
					"Custom HTTPS endpoint",
					catalogServices.map(({ id, name }) => [id, name]),
					Message.CatalogSource,
				),
				model.catalog === null
					? [
							pollField(
								"url",
								"Polling endpoint",
								"Enter a public HTTPS URL. Clear it to disable polling.",
							),
							pollField("cursor", "Cursor query parameter (optional)", "Defaults to cursor."),
							h.details.children(
								h.summary.children("Polling credential"),
								pollField("vault", "Vault ID"),
								pollField("credential", "Credential ID"),
							),
						]
					: catalogFields(model.catalog),
				pollField("interval", "Interval in seconds", "60 to 86400 seconds"),
				model.error === null ? null : Callout(h, "error", [model.error]),
				h.div.children(
					Button(h, { variant: "outline" })
						.disabled(model.pending || model.event === null)
						.on("click", Message.Add())
						.children("Add event"),
					Button(h).disabled(model.pending).on("click", Message.Save()).children("Save triggers"),
					Button(h, { variant: "outline" })
						.disabled(model.pending)
						.on("click", Message.Cancel())
						.children("Cancel"),
				),
			)
		},
	})
	.pipe(
		Component.provide(
			Layer.mergeAll(SaveTriggers.layer, ListWorkspaceItems.layer, ListVaultCredentials.layer),
		),
	)
