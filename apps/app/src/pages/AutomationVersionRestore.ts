import {
	automationsRestoreDraft,
	automationsRetrieve,
	automationsRetrieveDraft,
} from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Effect, Schema } from "effect"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { errorMessage } from "../api.ts"
import { readAutomationScope, scopedAutomationClient } from "../automation-write-scope.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"

const Revision = { id: Schema.String, source: Schema.Int }
const DraftEdit = { scope: Schema.String, revision: Schema.Int, base: Schema.Int }
const State = UiSchema.TaggedEnum({
	Loading: {},
	Ready: DraftEdit,
	Occupied: {},
	Unavailable: {},
	Restored: {},
	Failed: { message: Schema.String },
})
const Message = UiSchema.TaggedEnum({ Confirm: {}, OpenDraft: {}, Loaded: { state: State } })

class CheckDraft extends Command.Service<CheckDraft>()("dashboard/CheckAutomationVersionDraft", {
	args: Revision,
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id, source }) =>
		Effect.promise(async (signal) => {
			try {
				const scope = await readAutomationScope(signal)
				const client = scopedAutomationClient(scope)
				const request = { path: { automation_id: id }, signal }
				const [current, draft] = await Promise.all([
					client(automationsRetrieve, request),
					client(automationsRetrieveDraft, request),
				])
				const state =
					current.status === "archived" || source >= current.revision
						? State.Unavailable()
						: draft.draft.status === "empty"
							? State.Ready({ scope, revision: draft.revision, base: current.revision })
							: State.Occupied()
				return Message.Loaded({ state })
			} catch (error) {
				return Message.Loaded({ state: State.Failed({ message: errorMessage(error) }) })
			}
		}),
	)
}

class SaveDraft extends Command.Service<SaveDraft>()("dashboard/RestoreAutomationVersionDraft", {
	args: { ...Revision, ...DraftEdit },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ id, source, scope, revision, base }) =>
		Effect.promise(async (signal) => {
			try {
				await scopedAutomationClient(scope)(automationsRestoreDraft, {
					path: { automation_id: id },
					body: { revision, base_revision: base, source_revision: source },
					signal,
				})
				return Message.Loaded({ state: State.Restored() })
			} catch (error) {
				return Message.Loaded({ state: State.Failed({ message: errorMessage(error) }) })
			}
		}),
	)
}

export const AutomationVersionRestore = Html.component({
	name: "AutomationVersionRestore",
	props: Schema.Struct({ ...Revision, draftHref: Schema.String }),
	model: State,
	message: Message,
	restore: false,
})
	.make({
		init: ($) =>
			$.set(State.Loading()).run(CheckDraft.make({ id: $.props.id, source: $.props.source })),
		update: {
			Loaded: (_, { state }) => state,
			OpenDraft: ($) => $.run(Navigate.make({ href: $.props.draftHref })),
			Confirm: ($) => {
				if ($.model._tag !== "Ready") {
					return $.model
				}
				const { scope, revision, base } = $.model
				return $.run(
					SaveDraft.make({ id: $.props.id, source: $.props.source, scope, revision, base }),
				)
			},
		},
		view: (h, state) => {
			const draftLink = () =>
				routeLink(h, h.props.draftHref, Message.OpenDraft())
					.attrs(sx(ui.underlined))
					.children("Open draft")
			switch (state._tag) {
				case "Loading":
					return h.p.attr("role", "status").children("Checking draft…")
				case "Ready": {
					const saving = h.isRunning(SaveDraft)
					return h.div.children(
						h.p.children(
							`Use revision ${h.props.source} for a new draft based on revision ${state.base}.`,
						),
						Button(h, { size: "sm", variant: "outline" })
							.disabled(saving)
							.on("click", Message.Confirm())
							.children(saving ? "Restoring…" : "Create draft"),
					)
				}
				case "Unavailable":
					return Callout(h, "error", [
						"Choose an earlier revision of an active or paused Automation.",
					])
				case "Occupied":
					return h.div.children(h.p.children("This Automation already has a draft."), draftLink())
				case "Restored":
					return h.div.children(
						h.p.attr("role", "status").children("Restored to Draft workflow."),
						draftLink(),
					)
				case "Failed":
					return Callout(h, "error", [state.message])
			}
		},
	})
	.pipe(Component.provide([CheckDraft.layer, SaveDraft.layer]))
