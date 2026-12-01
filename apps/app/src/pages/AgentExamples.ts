import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout, Field, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Schema } from "effect"
import { integrationStyles as styles } from "../agent-styles.ts"
import { checkfu, deploymentApiUrl } from "../api.ts"
import { CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { integrationExamples, normalizeIntegrationUrl } from "../integration-examples.ts"
import { selection } from "../selection.ts"

const EnvironmentPage = Schema.Struct({
	rows: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			name: Schema.String,
			archived_at: Schema.NullOr(Schema.String),
		}),
	),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})
class ListEnvironments extends Query.InfiniteService<ListEnvironments>()(
	"dashboard/AgentExampleEnvironments",
	{
		page: EnvironmentPage,
		items: (page: typeof EnvironmentPage.Type) => page.rows,
		key: ({ id }) => id,
		cursor: Schema.String,
		next: ({ next }, pages) =>
			next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
				? Option.none()
				: Option.some(next),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer((_, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const result = await checkfu.environments.list(Option.getOrUndefined(cursor), signal)
				return { rows: result.data, cursor: Option.getOrNull(cursor), next: result.next_page }
			},
			catch: collectionError,
		}),
	)
}
class DeploymentUrl extends Query.Service<DeploymentUrl>()("dashboard/AgentExampleDeploymentUrl", {
	success: Schema.String,
	error: CollectionError,
	staleTime: 60_000,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async () => {
				const url = await deploymentApiUrl()
				normalizeIntegrationUrl(url)
				return url
			},
			catch: collectionError,
		}),
	)
}
class RetryExamples extends Command.Service<RetryExamples>()("dashboard/RetryAgentExamples", {
	invalidates: () => [ListEnvironments.entry({}), DeploymentUrl.entry({})],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const languages = ["TypeScript", "HTTP", "CLI"] as const
const Language = Schema.Literals(languages)
const Message = UiSchema.TaggedEnum({
	ChangedEnvironment: { id: Schema.String },
	ChangedTask: { task: Schema.String },
	ChangedLanguage: { language: Language },
	LoadMore: {},
	Retry: {},
	CreateEnvironment: {},
})
type Message = typeof Message.Type

const instructions = {
	TypeScript: "Install @checkfu/sdk, save as start.mjs, then run node start.mjs.",
	CLI: "Install the Checkfu CLI, then paste into your shell.",
	HTTP: "Paste into a shell with curl installed.",
} as const

export const AgentExamples = Html.component({
	name: "AgentUseWithCode",
	props: Schema.Struct({ id: Schema.String, version: Schema.Finite }),
	model: Schema.Struct({
		environment: Schema.NullOr(Schema.String),
		language: Language,
		task: Schema.String,
	}),
	message: Message,
	restore: false,
	queries: {
		environments: { query: ListEnvironments, args: () => ({}) },
		url: { query: DeploymentUrl, args: () => ({}) },
	},
})
	.make({
		init: () => ({
			environment: null,
			language: "TypeScript",
			task: "Describe what you can help with.",
		}),
		update: {
			ChangedEnvironment: ($, { id }) => $.evolve({ environment: id }),
			ChangedTask: ($, { task }) => $.evolve({ task }),
			ChangedLanguage: ($, { language }) => $.evolve({ language }),
			LoadMore: ($) => $.loadMore("environments"),
			Retry: ($) =>
				valueOf($.queries.environments)?.more._tag === "Failed"
					? $.loadMore("environments")
					: $.run(RetryExamples.make()),
			CreateEnvironment: ($) => $.run(Navigate.make({ href: "/environments/new" })),
		},
		view: (h, { environment, language, task }) => {
			const { id, version } = h.props
			const page = valueOf(h.queries.environments)
			const items = (page?.items ?? []).filter(({ archived_at }) => archived_at === null)
			const selected = selection(items, environment ?? undefined)
			const urlError = errorOf(h.queries.url)
			const baseUrl = urlError === undefined ? valueOf(h.queries.url) : undefined
			const error =
				errorOf(h.queries.environments) ??
				urlError ??
				(page?.more._tag === "Failed" ? page.more.error : undefined)
			const taskError =
				task.length > MAX_MESSAGE_TEXT_LENGTH
					? `Enter up to ${MAX_MESSAGE_TEXT_LENGTH.toLocaleString("en-US")} UTF-16 code units.`
					: undefined
			const code =
				baseUrl === undefined || selected.id === "" || task.trim() === "" || taskError !== undefined
					? undefined
					: integrationExamples({
							baseUrl,
							agentId: id,
							version,
							environmentId: selected.id,
							task,
						})[language]
			const counts = new Map<string, number>()
			for (const { name } of items) {
				const label = displayText(name)
				counts.set(label, (counts.get(label) ?? 0) + 1)
			}
			return h.section
				.attrs({ "aria-label": "Integration examples", ...sx(styles.section) })
				.children(
					h.div.children(
						h.h2.attrs(sx(ui.label)).children("Use with code"),
						h.p
							.attrs(sx(styles.description))
							.children(
								`Start a new session using agent v${version}. Set CHECKFU_API_KEY in your local shell to the API key you use to sign in. Add any workspace resources or MCP credentials your application needs to the request.`,
							),
					),
					Field(
						h,
						{
							id: "agent-example-environment",
							label: "Example environment",
							...(selected.gone
								? {
										error:
											"The example environment you chose is no longer available. Choose another.",
									}
								: {}),
						},
						(attrs) => [
							Select(h)
								.attrs({ ...attrs, required: "" })
								.value(selected.id)
								.on("change", ({ value }) => Message.ChangedEnvironment({ id: value }))
								.children(
									selected.id === ""
										? h.option.attrs({ value: "", disabled: "" }).children("Choose an environment")
										: null,
									items.map(({ id, name }) =>
										h.option
											.key(id)
											.attr("value", id)
											.children(
												(counts.get(displayText(name)) ?? 0) > 1 ? `${name} · ${id}` : name,
											),
									),
								),
						],
					),
					page === undefined || page.more._tag === "End"
						? null
						: Button(h, { size: "sm", variant: "ghost" })
								.disabled(h.queries.environments.waiting || page.more._tag === "Loading")
								.on("click", Message.LoadMore())
								.children("Load more environments"),
					page?.more._tag === "End" && items.length === 0
						? h.p
								.attrs(sx(ui.hint))
								.children(
									routeLink<Message>(h, "/environments/new", Message.CreateEnvironment())
										.attrs(sx(ui.underlined))
										.children("Create an environment"),
									" to generate an example.",
								)
						: null,
					Field(
						h,
						{
							id: "agent-example-task",
							label: "Example task",
							...(taskError === undefined ? {} : { error: taskError }),
						},
						(attrs) => [
							Textarea(h)
								.attrs({ ...attrs, rows: "2" })
								.value(task)
								.on("input", ({ value }) => Message.ChangedTask({ task: value })),
						],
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
					error === undefined && (page === undefined || baseUrl === undefined)
						? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading examples…")
						: null,
					code === undefined
						? null
						: h.div.attrs(sx(styles.panel)).children(
								h.div.attrs(sx(styles.toolbar)).children(
									h.div
										.attrs({ role: "group", "aria-label": "Example language", ...sx(styles.row) })
										.children(
											languages.map((option) =>
												Button(h, {
													size: "sm",
													variant: option === language ? "outline" : "ghost",
												})
													.key(option)
													.attr("aria-pressed", String(option === language))
													.on("click", Message.ChangedLanguage({ language: option }))
													.children(option),
											),
										),
									CopyButton(h, {
										key: language,
										props: { value: code, label: `Copy ${language} example` },
									}),
								),
								h.p.attrs(sx(styles.exampleInstructions)).children(instructions[language]),
								h.pre.attrs(sx(styles.preview)).children(h.code.children(code)),
							),
				)
		},
	})
	.pipe(Component.provide([ListEnvironments.layer, DeploymentUrl.layer, RetryExamples.layer]))

const displayText = (label: string) => label.trim().replaceAll(/\s+/gu, " ")
