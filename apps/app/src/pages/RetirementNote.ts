import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Schema } from "effect"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { AgentCredentials, ModelRetirement } from "../effect-ui/AgentData.ts"
import type { WorkspaceModelChoice } from "../effect-ui/AgentData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import type { CredentialChoice } from "../model-provider-credentials.ts"

const dayLabel = (day: string) =>
	new Date(day).toLocaleDateString(undefined, { timeZone: "UTC", dateStyle: "long" })

/** Says when an agent's model stops being served and which one to use instead; nothing for any other model. */
export const RetirementNote = Html.component({
	name: "RetirementNote",
	props: Schema.Struct({ id: Schema.String }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
	queries: {
		model: {
			query: ModelRetirement,
			args: ({ props }) => ({ id: props.id }),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => null,
		update: {},
		view: (h) => {
			const found = valueOf(h.queries.model)
			if (found?.retires_on === undefined) {
				return h.span.attr("hidden", "").children()
			}
			const instead = found.replaced_by === undefined ? "" : ` Use ${found.replaced_by} instead.`
			return h.p.attrs(sx(ui.controlHint)).children(
				found.unusable_reason === "model_retired"
					? `Retired on ${dayLabel(found.retires_on)}. ${
							// A gateway names no day of its own, so sessions already on its model go on.
							h.props.id.startsWith("cloudflare-ai-gateway/")
								? "New agents cannot use it."
								: "No session can run on it."
						}${instead}`
					: `Retires on ${dayLabel(found.retires_on)}.${instead}`,
			)
		},
	})
	.pipe(Component.provide(ModelRetirement.layer))

/** Why sessions cannot use the credential a saved default model needs, or null when nothing says so. */
export const credentialProblem = (
	{ id, credential }: typeof WorkspaceModelChoice.Type,
	keys: ReadonlyArray<CredentialChoice> | undefined,
	model: { readonly reason: string | null | undefined; readonly unlisted: boolean },
) => {
	if (credential !== "") {
		return keys === undefined || keys.some((key) => key.id === credential)
			? null
			: "The credential saved for this model was revoked. Choose another one."
	}
	if (model.reason === "provider_not_configured") {
		return "This model’s provider has no credential, so no session can run on it. Add one under Model provider credentials."
	}
	// A provider described by the workspace may serve a model that no list names.
	return model.unlisted && keys?.some(({ provider }) => id.startsWith(`${provider}/`)) === false
		? "This model is not in the list of models this workspace can use. Check its ID, and that its provider has a credential."
		: null
}

/** Says on another page why sessions cannot run on a workspace's default model; nothing while they can. */
export const DefaultModelProblem = Html.component({
	name: "DefaultModelProblem",
	props: Schema.Struct({ id: Schema.String, credential: Schema.String }),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
	queries: {
		keys: { query: AgentCredentials, args: () => ({}) },
		found: { query: ModelRetirement, args: ({ props }) => ({ id: props.id }), dropPrevious: true },
	},
})
	.make({
		init: () => null,
		update: {},
		view: (h) => {
			const problem = credentialProblem(h.props, valueOf(h.queries.keys), {
				reason: valueOf(h.queries.found)?.unusable_reason,
				unlisted: errorOf(h.queries.found)?.unavailable === true,
			})
			return problem === null ? h.span.attr("hidden", "") : Callout(h, "error", [problem])
		},
	})
	.pipe(Component.provide([AgentCredentials.layer, ModelRetirement.layer]))
