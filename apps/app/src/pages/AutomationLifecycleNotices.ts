import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { checkfu } from "../api.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { valueOf } from "../effect-ui/query-result.ts"

const Event = UiSchema.TaggedEnum({ Cancel: {}, Confirm: {} })

export const AutomationArchiveConfirmation = Html.component({
	name: "AutomationArchiveConfirmation",
	props: Schema.Struct({
		id: Schema.String,
		name: Schema.String,
		revision: Schema.Finite,
		pending: Schema.Boolean,
	}),
	model: Schema.Struct({}),
	message: Event,
	events: Event,
	restore: false,
}).make({
	init: () => ({}),
	update: {
		Cancel: ($) => $.emit(Event.Cancel()),
		Confirm: ($) => $.emit(Event.Confirm()),
	},
	view: (h) => {
		const { id, name, revision, pending } = h.props
		return ConfirmAction(h, {
			id,
			label: pending ? "Archiving…" : "Archive automation",
			description: `Archive ${name} (revision ${revision})? This stops new runs. Past runs stay available.`,
			pending,
			confirm: Event.Confirm(),
			cancel: Event.Cancel(),
		})
	},
})

const pauseGuidance = (reason: string | null): string => {
	switch (reason) {
		case "agent_unavailable":
			return "The selected agent or version is unavailable. Choose an available agent version, then resume the automation."
		case "environment_unavailable":
			return "The selected environment is unavailable. Choose an available environment, then resume the automation."
		case "resource_unavailable":
			return "An input required to start the session is unavailable. Check the failed run for details, correct the input, then resume the automation."
		case "judgment_credential_rejected":
		case "judgment_unavailable":
			return "Choose a working TypeSafe credential on the decision step or set a valid deployment key, then resume the automation."
		case "schedule_exhausted":
			return "The schedule has no upcoming runs. Update the schedule, then resume the automation."
		case "graph_unusable":
			return "A step of the workflow leads to a step that does not exist. Correct the workflow, then resume the automation."
		case null:
			return "This automation is paused. Check its latest run for details before resuming."
		default:
			return `This automation is paused (${reason}). Check its latest run for details before resuming.`
	}
}

const LostVault = Schema.Struct({ id: Schema.String, name: Schema.NullOr(Schema.String) })

/** The vaults of an automation that are archived, by name, or deleted, without one. */
class LostVaults extends Query.Service<LostVaults>()("dashboard/LostVaults", {
	args: { ids: Schema.Array(Schema.String) },
	success: Schema.Array(LostVault),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ ids }) =>
		Effect.forEach(
			ids,
			(id) =>
				Effect.tryPromise({
					try: (signal) => checkfu.vaults.retrieve(id, signal),
					catch: collectionError,
				}).pipe(
					Effect.map(({ archived_at, display_name }) =>
						archived_at === null ? [] : [{ id, name: display_name }],
					),
					Effect.catchIf(
						({ unavailable }) => unavailable,
						() => Effect.succeed([{ id, name: null }]),
					),
				),
			{ concurrency: 4 },
		).pipe(Effect.map((read) => read.flat())),
	)
}

const PauseMessage = UiSchema.TaggedEnum({ Open: { href: Schema.String }, Edit: {} })
const PauseEvents = UiSchema.TaggedEnum({ Edit: {} })

export const AutomationPauseGuidance = Html.component({
	name: "AutomationPauseGuidance",
	props: Schema.Struct({
		reason: Schema.NullOr(Schema.String),
		vaultIds: Schema.Array(Schema.String),
	}),
	model: Schema.Null,
	message: PauseMessage,
	events: PauseEvents,
	restore: false,
	queries: {
		lost: {
			query: LostVaults,
			args: ({ props: { reason, vaultIds } }) =>
				reason === "resource_unavailable" && vaultIds.length > 0
					? { ids: [...new Set(vaultIds)] }
					: undefined,
		},
	},
})
	.make({
		init: () => null,
		update: {
			Open: ($, { href }) => $.run(Navigate.make({ href })),
			Edit: ($) => $.emit(PauseEvents.Edit()),
		},
		view: (h) => {
			const lost = valueOf(h.queries.lost) ?? []
			return lost.length === 0
				? Callout(h, "info", [pauseGuidance(h.props.reason)])
				: Callout(h, "info", [
						...lost.map(({ id, name }) => {
							const href = `/vaults/${encodeURIComponent(id)}`
							return h.p
								.key(id)
								.children(
									"Vault ",
									name === null
										? id
										: routeLink(h, href, PauseMessage.Open({ href }))
												.attrs(sx(ui.underlined))
												.children(name),
									` is ${name === null ? "deleted" : "archived"}, so its secrets are gone.`,
								)
						}),
						h.p.children("Choose another vault or remove this one, then resume the automation."),
						Button(h, { variant: "outline", size: "sm" })
							.on("click", PauseMessage.Edit())
							.children("Change vaults"),
					])
		},
	})
	.pipe(Component.provide([LostVaults.layer]))

export const AutomationExportReady = Html.component({
	name: "AutomationExportReady",
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) =>
		h.p
			.attrs({ role: "status", ...sx(ui.hint) })
			.children(
				"Unzip the project, then preview changes with ",
				h.code.attrs(sx(ui.code)).children("checkfu apply . --dry-run"),
				". Use the same API and workspace you exported from. Version 3 lockfiles require a CLI that supports workspace locks.",
			),
})
