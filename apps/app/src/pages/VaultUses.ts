import { pageCursor } from "../page-cursor.ts"
import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { automationsList } from "@checkfu/sdk/fetch"
import { apiRequest } from "../api.ts"
import { automationPath } from "../automation-run-path.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const SHOWN = 5

class AutomationsUsingVault extends Query.Service<AutomationsUsingVault>()(
	"dashboard/AutomationsUsingVault",
	{
		args: { vaultId: Schema.String },
		success: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(({ vaultId }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const using: Array<{ readonly id: string; readonly name: string }> = []
				let page: string | null = null
				const advance = pageCursor()
				do {
					const found: Awaited<ReturnType<typeof automationPage>> = await automationPage(
						page,
						signal,
					)
					for (const automation of found.data) {
						// Inputs, steps and triggers each name a vault in their own way, always by its ID.
						if (JSON.stringify(automation).includes(JSON.stringify(vaultId))) {
							using.push({ id: automation.id, name: automation.name })
						}
					}
					page = advance(found.next_page)
				} while (page !== null)
				return using
			},
			catch: collectionError,
		}),
	)
}
const automationPage = (page: string | null, signal: AbortSignal) =>
	apiRequest(automationsList, {
		query: { limit: 100, ...(page === null ? {} : { page }) },
		signal,
	})

const Message = UiSchema.TaggedEnum({ Open: { href: Schema.String } })

/** What archiving or deleting a vault, or one credential of it, breaks. It never holds up the action. */
export const VaultUses = Html.component({
	name: "VaultUses",
	props: Schema.Struct({ vaultId: Schema.String, credential: Schema.Boolean }),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
	queries: {
		automations: {
			query: AutomationsUsingVault,
			args: ({ props }) => ({ vaultId: props.vaultId }),
		},
	},
})
	.make({
		init: () => null,
		update: { Open: ($, { href }) => $.emit(Message.Open({ href })) },
		view: (h) => {
			const using = valueOf(h.queries.automations)
			if (using === undefined) {
				return h.p
					.attrs({ role: "status", ...sx(ui.hint) })
					.children(
						errorOf(h.queries.automations) === undefined
							? "Checking which Automations use this vault…"
							: "Could not check which Automations use this vault.",
					)
			}
			if (using.length === 0) {
				return h.p
					.attrs({ role: "status", ...sx(ui.hint) })
					.children("No live Automation uses this vault.")
			}
			const many = using.length > 1
			return Callout(h, "error", [
				h.p
					.attr("role", "status")
					.children(
						`${using.length} live Automation${many ? "s use" : " uses"} this vault. ${
							h.props.credential
								? "Runs that need this credential will fail."
								: `${many ? "Their" : "Its"} next runs will fail until you choose another vault there and resume ${many ? "them" : "it"}.`
						}`,
					),
				h.ul.children(
					using.slice(0, SHOWN).map(({ id, name }) => {
						const href = automationPath(id)
						return h.li
							.key(id)
							.children(
								routeLink(h, href, Message.Open({ href })).attrs(sx(ui.underlined)).children(name),
							)
					}),
				),
				using.length > SHOWN ? h.p.children(`and ${using.length - SHOWN} more`) : null,
			])
		},
	})
	.pipe(Component.provide([AutomationsUsingVault.layer]))
