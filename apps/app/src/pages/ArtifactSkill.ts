import { Button, Callout } from "@checkfu/ui/controls"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { ArtifactVersionKey } from "../effect-ui/ArtifactData.ts"
import { actionLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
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
				const href = hrefWith("/sessions/new", {
					artifact: id,
					artifact_version: version,
					artifact_use: "skill",
				})
				return actionLink(h, href, Message.Open({ href }), "outline").children(
					"Use as skill in a new session",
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
