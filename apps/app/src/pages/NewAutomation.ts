import { PageHeader } from "@checkfu/ui/compact-page-header"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { ReloadSessionSchedule, SessionSchedule } from "../effect-ui/SessionSchedule.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { incomingSetupHref, isSource, sources } from "../incoming-setup-paths.ts"
import { AutomationForm } from "./AutomationForm.ts"

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Saved: { id: Schema.String },
	Retry: {},
})

const selectedSource = (props: { readonly source?: string; readonly fromSession?: string }) =>
	props.fromSession === undefined && props.source !== undefined && isSource(props.source)
		? props.source
		: undefined

export const NewAutomation = Html.component({
	name: "NewAutomation",
	props: Schema.Struct({
		fromSession: Schema.optionalKey(Schema.String),
		source: Schema.optionalKey(Schema.String),
	}),
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: {
		seed: {
			query: SessionSchedule,
			args: ({ props }) =>
				props.fromSession === undefined ? undefined : { id: props.fromSession },
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => null,
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Saved: ($, { id }) => {
				const source = selectedSource($.props)
				return $.run(
					Navigate.make({
						href:
							source === undefined
								? `/automations/${encodeURIComponent(id)}`
								: incomingSetupHref(source, id),
					}),
				)
			},
			Retry: ($) =>
				$.props.fromSession === undefined
					? $.model
					: $.run(ReloadSessionSchedule.make({ id: $.props.fromSession })),
		},
		view: (h) => {
			const seed = valueOf(h.queries.seed)
			const error = errorOf(h.queries.seed)
			const source = selectedSource(h.props)
			const link = (href: string, label: string) =>
				routeLink(h, href, Message.Navigate({ href })).attrs(sx(ui.underlined)).children(label)
			return h.div.children(
				PageHeader(h, {
					title: source === undefined ? "New automation" : "New on-demand automation",
					breadcrumb: [
						source === undefined
							? link("/automations", "Automations")
							: link(incomingSetupHref(source), "Endpoint setup"),
					],
				}),
				source === undefined
					? null
					: h.p
							.attrs(sx(ui.hint))
							.children(
								`Choose what runs for ${sources[source]}. After saving, you’ll finish connecting the endpoint.`,
							),
				error === undefined
					? null
					: Callout(h, "error", [
							error.message,
							" ",
							Button(h, { size: "sm", variant: "outline" })
								.on("click", Message.Retry())
								.children("Retry"),
						]),
				seed === undefined
					? null
					: Callout(h, "info", [
							h.p.children(
								"Starting from ",
								link(`/sessions/${encodeURIComponent(seed.sessionId)}`, seed.title),
								". Each run starts a new workspace. Review the task copied from the first message.",
							),
							seed.hasMachineCredentials
								? h.p.children(
										"Machine credential bindings were copied. Select their vaults below to authorize scheduled runs. Selected vaults may also supply matching MCP credentials.",
									)
								: null,
							seed.hasRepositories
								? h.p.children(
										"Repository credentials are not copied. Scheduled runs currently support public repositories.",
									)
								: null,
						]),
				h.props.fromSession !== undefined && seed === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading session inputs…")
						: null
					: AutomationForm(h, {
							key: seed?.sessionId ?? "new",
							props: {
								initial: null,
								seed: seed ?? null,
								...(source === undefined ? {} : { source }),
							},
							onEmit: (event) =>
								event._tag === "Saved" ? Message.Saved({ id: event.id }) : undefined,
						}),
			)
		},
	})
	.pipe(Component.provide([SessionSchedule.layer, ReloadSessionSchedule.layer]))
