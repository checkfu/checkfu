import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { artifactMountPath } from "../artifact-mount-setup.ts"
import { styles } from "../artifact-styles.ts"
import { ArtifactVersionKey } from "../effect-ui/ArtifactData.ts"
import { actionLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { valueOf } from "../effect-ui/query-result.ts"
import { MountStatus } from "../effect-ui/WorkspaceData.ts"
import { checkMount } from "../effect-ui/workspace-mount-read.ts"

const skillStyles = stylex.create({
	panel: {
		display: "grid",
		gap: space.md,
		border: `1px solid ${color.border}`,
		borderRadius: radius.lg,
		padding: space.lg,
	},
})

const Events = UiSchema.TaggedEnum({ Unauthorized: {} })
const Message = UiSchema.TaggedEnum({
	Open: { href: Schema.String },
	Retry: {},
	CheckedSession: { signedOut: Schema.Boolean },
})
class ReadSkill extends Query.Service<ReadSkill>()("dashboard/ReadArtifactSkill", {
	args: ArtifactVersionKey.fields,
	success: MountStatus,
	staleTime: 0,
	// Returning from sign-in starts a fresh authorization check.
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ id, version }) =>
		Effect.promise((signal) => checkMount({ kind: "skill", id, version: String(version) }, signal)),
	)
}

class ReloadSkill extends Command.Service<ReloadSkill>()("dashboard/ReloadArtifactSkill", {
	args: ArtifactVersionKey.fields,
	invalidates: (args) => [ReadSkill.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const ArtifactSkill = Html.component({
	name: "ArtifactSkill",
	props: ArtifactVersionKey,
	model: Schema.Null,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		skill: {
			query: ReadSkill,
			args: ({ props }) => props,
			dropPrevious: true,
			onChange: (result) => {
				const outcome = valueOf(result)
				return Message.CheckedSession({
					signedOut: !result.waiting && outcome?._tag === "Failed" && outcome.signedOut,
				})
			},
		},
	},
})
	.make({
		init: () => null,
		update: {
			Open: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) => $.run(ReloadSkill.make($.props)),
			CheckedSession: ($, { signedOut }) => (signedOut ? $.emit(Events.Unauthorized()) : $.model),
		},
		view: (h) => {
			const skill = valueOf(h.queries.skill)
			const panel = h.section.attrs({ "aria-label": "Skill", ...sx(skillStyles.panel) })
			const heading = h.h3.attrs(sx(ui.label)).children("Skill")
			if (skill?._tag === "Active") {
				const pin = { ...h.props, kind: "skill" } as const
				const session = artifactMountPath("/sessions/new", pin)
				const automation = artifactMountPath("/automations/new", pin)
				return panel.children(
					heading,
					h.p.attrs(sx(ui.body)).children(skill.label),
					h.div
						.attrs(sx(styles.form))
						.children(
							actionLink(h, session, Message.Open({ href: session }), "outline").children(
								"Use as skill in a new session",
							),
							actionLink(h, automation, Message.Open({ href: automation }), "outline").children(
								"Use as skill in a new automation",
							),
						),
				)
			}
			if (skill?._tag === "Invalid") {
				return panel.children(heading, Callout(h, "info", [skill.message]))
			}
			if (skill?._tag === "Gone" || skill?._tag === "Failed") {
				return panel.children(
					heading,
					Callout(h, "error", [
						"Could not check this skill. ",
						Button(h, { size: "sm", variant: "outline" })
							.on("click", Message.Retry())
							.children("Retry skill check"),
					]),
				)
			}
			return panel.children(heading, h.p.attr("role", "status").children("Checking skill…"))
		},
	})
	.pipe(Component.provide([ReadSkill.layer, ReloadSkill.layer]))
