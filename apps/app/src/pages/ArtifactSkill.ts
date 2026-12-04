import { Button, Callout } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { artifactMountPath } from "../artifact-mount-setup.ts"
import { styles } from "../artifact-styles.ts"
import { ArtifactVersionKey } from "../effect-ui/ArtifactData.ts"
import { actionLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { GetMountChecks, ReloadMountChecks } from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const Message = UiSchema.TaggedEnum({ Open: { href: Schema.String }, Retry: {} })
const skillArgs = ({ id, version }: typeof ArtifactVersionKey.Type) => ({
	refs: [{ kind: "skill" as const, id, version: String(version) }],
})

export const ArtifactSkill = Html.component({
	name: "ArtifactSkill",
	props: ArtifactVersionKey,
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: {
		skill: { query: GetMountChecks, args: ({ props }) => skillArgs(props), dropPrevious: true },
	},
})
	.make({
		init: () => null,
		update: {
			Open: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => $.run(ReloadMountChecks.make(skillArgs($.props))),
		},
		view: (h) => {
			const { id, version } = h.props
			const skill = valueOf(h.queries.skill)?.[0]?.result
			if (skill?._tag === "Active") {
				const pin = { id, version, kind: "skill" } as const
				const session = artifactMountPath("/sessions/new", pin)
				const automation = artifactMountPath("/automations/new", pin)
				return h.div
					.attrs(sx(styles.form))
					.children(
						actionLink(h, session, Message.Open({ href: session }), "outline").children(
							"Use as skill in a new session",
						),
						actionLink(h, automation, Message.Open({ href: automation }), "outline").children(
							"Use as skill in a new automation",
						),
					)
			}
			if (skill?._tag === "Invalid") {
				return Callout(h, "info", [skill.message])
			}
			if (
				skill?._tag === "Gone" ||
				skill?._tag === "Failed" ||
				errorOf(h.queries.skill) !== undefined
			) {
				return Callout(h, "error", [
					"Could not check this skill. ",
					Button(h, { size: "sm", variant: "outline" })
						.on("click", Message.Retry())
						.children("Try again"),
				])
			}
			return h.p.attr("role", "status").children("Checking skill…")
		},
	})
	.pipe(Component.provide([GetMountChecks.layer, ReloadMountChecks.layer]))
