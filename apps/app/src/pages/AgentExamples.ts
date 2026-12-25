import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button, Callout, Field, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Effect, Option, Schema } from "effect"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { checkfu } from "../api.ts"
import { deploymentApiUrl } from "../deployment-api-url.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { integrationExamples, normalizeIntegrationUrl } from "../integration-examples.ts"
import { selection } from "../selection.ts"

const styles = stylex.create({
	section: {
		maxWidth: "48rem",
		display: "flex",
		flexDirection: "column",
		rowGap: space.xl,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		padding: space.page,
	},
	description: {
		marginTop: space.xs,
		fontSize: font.sm,
		lineHeight: "1.25rem",
		color: color.mutedText,
	},
	panel: {
		minWidth: "0",
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 30%, transparent)`,
	},
	toolbar: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.md,
		borderBottomStyle: "solid",
		borderBottomWidth: 1,
		borderBottomColor: color.border,
		paddingInline: space.lg,
		paddingBlock: space.md,
	},
	row: {
		display: "flex",
		gap: space.xs,
	},
	exampleInstructions: {
		borderBottomStyle: "solid",
		borderBottomWidth: 1,
		borderBottomColor: color.border,
		paddingInline: space.xl,
		paddingBlock: space.md,
		fontSize: font.xs,
		lineHeight: "1rem",
		color: color.mutedText,
	},
	preview: {
		maxHeight: "32rem",
		overflow: "auto",
		padding: space.xl,
		fontSize: font.control,
	},
})

const NewEnvironment = Component.lazy("ExampleEnvironment", () =>
	import("./NewEnvironment.ts").then(({ NewEnvironment }) => NewEnvironment),
)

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
		args: { created: Schema.NullOr(Schema.String) },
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
		idleTimeToLive: 0,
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
	args: { created: Schema.NullOr(Schema.String) },
	invalidates: ({ created }) => [ListEnvironments.entry({ created }), DeploymentUrl.entry({})],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const CreateEnvironmentTrigger = Html.ref("CreateExampleEnvironment", "button")
const ExampleEnvironment = Html.ref("ExampleEnvironment", "select")

const languages = ["TypeScript", "HTTP", "CLI"] as const
const Language = Schema.Literals(languages)
const Message = UiSchema.TaggedEnum({
	ChangedEnvironment: { id: Schema.String },
	ChangedTask: { task: Schema.String },
	ChangedLanguage: { language: Language },
	LoadMore: {},
	Retry: {},
	CreateEnvironment: {},
	EnvironmentCreated: { id: Schema.String },
	CancelEnvironment: {},
	FocusEnvironment: {},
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
		creatingEnvironment: Schema.Boolean,
		createdEnvironment: Schema.NullOr(Schema.String),
		language: Language,
		task: Schema.String,
	}),
	message: Message,
	restore: false,
	queries: {
		environments: {
			query: ListEnvironments,
			args: ({ model }) => ({ created: model.createdEnvironment }),
			dropPrevious: true,
		},
		url: { query: DeploymentUrl, args: () => ({}) },
	},
})
	.make({
		init: () => ({
			environment: null,
			creatingEnvironment: false,
			createdEnvironment: null,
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
					: $.run(RetryExamples.make({ created: $.model.createdEnvironment })),
			CreateEnvironment: ($) => $.evolve({ creatingEnvironment: true }),
			CancelEnvironment: ($) =>
				$.evolve({ creatingEnvironment: false }).run(
					HtmlCommand.focus(CreateEnvironmentTrigger, ({ found }) =>
						found ? Component.noop : Message.FocusEnvironment(),
					),
				),
			FocusEnvironment: ($) => $.run(HtmlCommand.focus(ExampleEnvironment, () => Component.noop)),
			EnvironmentCreated: ($, { id }) =>
				$.evolve({
					creatingEnvironment: false,
					createdEnvironment: id,
					environment: id,
				}).run(focusWhenLost(ExampleEnvironment)),
		},
		view: (h, { environment, creatingEnvironment, createdEnvironment, language, task }) => {
			const { id, version } = h.props
			const page = valueOf(h.queries.environments)
			const items = (page?.items ?? []).filter(({ archived_at }) => archived_at === null)
			const selected = selection(items, environment ?? undefined)
			const selectionMissing =
				selected.gone && page?.more._tag === "End" && !h.queries.environments.waiting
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
				creatingEnvironment ||
				baseUrl === undefined ||
				selected.id === "" ||
				task.trim() === "" ||
				taskError !== undefined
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
						h.h2.attrs(sx(ui.label)).children("Code examples"),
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
							...(selectionMissing
								? {
										error:
											"The example environment you chose is no longer available. Choose another.",
									}
								: {}),
						},
						(attrs) => [
							Select(h)
								.ref(ExampleEnvironment)
								.attrs({ ...attrs, required: "" })
								.value(selected.id)
								.on("change", ({ value }) => Message.ChangedEnvironment({ id: value }))
								.children(
									selected.id === ""
										? h.option
												.attr("value", "")
												.children(
													page?.more._tag === "End" && items.length === 0
														? "No environments yet"
														: "Choose an environment",
												)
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
					selectionMissing && createdEnvironment === environment
						? Button(h, { variant: "ghost", size: "sm" })
								.on("click", Message.Retry())
								.children("Reload environments")
						: null,
					creatingEnvironment
						? NewEnvironment(h, {
								props: { embedded: true },
								onEmit: {
									ChangedCreate: () => undefined,
									Created: ({ id }) => Message.EnvironmentCreated({ id }),
									Cancelled: () => Message.CancelEnvironment(),
								},
								fallback: (result) =>
									h.div.children(
										h.p
											.attr("role", "status")
											.children(
												result._tag === "Failure"
													? "Could not load environment setup. Reload to try again."
													: "Loading environment setup…",
											),
										Button(h, { variant: "ghost" })
											.on("click", Message.CancelEnvironment())
											.children("Cancel environment setup"),
									),
							})
						: page?.more._tag === "End" && items.length === 0
							? h.p
									.attrs(sx(ui.hint))
									.children(
										Button(h, { variant: "outline", size: "sm" })
											.ref(CreateEnvironmentTrigger)
											.on("click", Message.CreateEnvironment())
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
									.children("Try again"),
							]),
					error === undefined && (page === undefined || baseUrl === undefined)
						? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading examples…")
						: null,
					h.div.attrs(sx(styles.panel)).children(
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
											.attr("aria-pressed", option === language ? "true" : "false")
											.on("click", Message.ChangedLanguage({ language: option }))
											.children(option),
									),
								),
							code === undefined
								? null
								: CopyButton(h, {
										key: language,
										props: { value: code, label: `Copy ${language} example` },
									}),
						),
						code === undefined
							? null
							: [
									h.p.attrs(sx(styles.exampleInstructions)).children(instructions[language]),
									h.pre.attrs(sx(styles.preview)).children(h.code.children(code)),
								],
					),
				)
		},
	})
	.pipe(Component.provide([ListEnvironments.layer, DeploymentUrl.layer, RetryExamples.layer]))

const displayText = (label: string) => label.trim().replaceAll(/\s+/gu, " ")
