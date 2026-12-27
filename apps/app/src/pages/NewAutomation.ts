import { PageHeader } from "@checkfu/ui/compact-page-header"
import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { ReloadSessionSchedule, SessionSchedule } from "../effect-ui/SessionSchedule.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { retryButton } from "../effect-ui/RetryButton.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { incomingSetupHref, isSource, sources } from "../incoming-setup-paths.ts"
import { AutomationForm } from "./AutomationForm.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const RecipeGallery = Component.lazy("AutomationRecipeGallery", () =>
	import("./AutomationRecipeGallery.ts").then(
		({ AutomationRecipeGallery }) => AutomationRecipeGallery,
	),
)

const Message = UiSchema.TaggedEnum({
	Navigate: { href: Schema.String },
	Retry: {},
})
const appName = /^[a-z0-9][a-z0-9-]{0,79}$/u
const catalogPrefix = "catalog:"

const selectedSource = (props: { readonly source?: string; readonly from_session?: string }) =>
	!props.from_session &&
	props.source !== undefined &&
	(isSource(props.source) ||
		(props.source.startsWith(catalogPrefix) &&
			appName.test(props.source.slice(catalogPrefix.length))))
		? props.source
		: undefined

export const NewAutomation = Html.component({
	name: "NewAutomation",
	props: Schema.Struct({
		from_session: Schema.optionalKey(Schema.String),
		source: Schema.optionalKey(Schema.String),
		poll_source: Schema.optionalKey(Schema.String),
		environment: Schema.optionalKey(Schema.String),
		mode: Schema.optionalKey(Schema.Literal("recipes")),
	}),
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: {
		seed: {
			query: SessionSchedule,
			args: ({ props }) => (props.from_session ? { id: props.from_session } : undefined),
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => null,
		update: {
			Navigate: ($, { href }) => $.run(Navigate.make({ href })),
			Retry: ($) =>
				$.props.from_session
					? $.run(ReloadSessionSchedule.make({ id: $.props.from_session }))
					: $.model,
		},
		view: (h) => {
			const seed = valueOf(h.queries.seed)
			const error = errorOf(h.queries.seed)
			const source = selectedSource(h.props)
			const pollSource =
				h.props.from_session === undefined &&
				h.props.source === undefined &&
				h.props.poll_source !== undefined &&
				appName.test(h.props.poll_source)
					? h.props.poll_source
					: undefined
			const initialTrigger =
				!h.props.from_session && h.props.source === "schedule" ? "cron" : undefined
			const link = (href: string, label: string) =>
				routeLink(h, href, Message.Navigate({ href })).attrs(sx(ui.underlined)).children(label)
			if (
				h.props.mode === "recipes" &&
				h.props.from_session === undefined &&
				h.props.source === undefined &&
				pollSource === undefined
			) {
				return RecipeGallery(h, {
					key: h.props.environment ?? "recipes",
					props: { environment: h.props.environment ?? "" },
					fallback: (result) => loadingPart(h, result, "recipes"),
				})
			}
			const recipeHref =
				h.props.from_session === undefined &&
				h.props.source === undefined &&
				pollSource === undefined
					? h.props.environment === undefined
						? "/automations/new?mode=recipes"
						: `/automations/new?mode=recipes&environment=${encodeURIComponent(h.props.environment)}`
					: undefined
			return h.div.children(
				PageHeader(h, {
					title: source === undefined ? "New automation" : "New on-demand automation",
					breadcrumb: [
						source === undefined
							? link("/automations", "Automations")
							: link(incomingSetupHref(source), "Endpoint setup"),
					],
					...(recipeHref === undefined
						? {}
						: {
								actions: [
									link("/integrations?view=catalog&category=trigger", "Choose an app trigger"),
									link(recipeHref, "Start with a recipe"),
								],
							}),
				}),
				source === undefined
					? null
					: h.p
							.attrs(sx(ui.hint))
							.children(
								`Configure the ${isSource(source) ? sources[source] : "webhook"} run, then connect.`,
							),
				error === undefined
					? null
					: Callout(h, "error", [error.message, " ", retryButton(h, error, Message.Retry())]),
				seed === undefined
					? null
					: Callout(h, "info", [
							h.p.children(
								"From ",
								link(`/sessions/${encodeURIComponent(seed.sessionId)}`, seed.title),
								". Each run starts a new workspace.",
							),
							seed.omittedImages
								? h.p.children(
										"Scheduled messages use text only. Describe the original images in the message before scheduling.",
									)
								: null,
							seed.draft.context.forMachine
								? h.p.children("Select Vaults for copied credential bindings.")
								: null,
							seed.customizedTools
								? h.p.children("The saved Agent’s tools and connections apply to this draft.")
								: null,
							seed.hasRepositories
								? h.p.children("Repository credentials are not copied. Use public repositories.")
								: null,
						]),
				h.props.from_session && seed === undefined
					? error === undefined
						? h.p.attr("role", "status").children("Loading session inputs…")
						: null
					: AutomationForm(h, {
							key: seed?.sessionId ?? "new",
							props: {
								initial: null,
								seed: seed ?? null,
								...(source === undefined ? {} : { source }),
								...(pollSource === undefined ? {} : { pollSource, workflow: true }),
								...(initialTrigger === undefined ? {} : { initialTrigger }),
								...(h.props.environment === undefined
									? {}
									: { environmentId: h.props.environment.trim() }),
							},
						}),
			)
		},
	})
	.pipe(Component.provide([SessionSchedule.layer, ReloadSessionSchedule.layer]))
