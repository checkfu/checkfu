import { agentWrites } from "../resource-writes-api.ts"
import { AgentTestAccount, AgentTestAccounts, SessionTestAccounts } from "../agent-test-setup.ts"
import { CatalogChanged, CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { AGENT_HARNESSES, isAgentHarness, normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import type { View } from "@effect/ui"
import { Html, HtmlCommand } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import {
	ApiError,
	checkfu,
	errorMessage,
	isAcceptedReceipt,
	isSignedOut,
	newIdempotencyKey,
} from "../api.ts"
import { draftOf, emptyDraft, hasProblems, problemsOf } from "../agent-draft.ts"
import type { DraftProblems } from "../agent-draft.ts"
import { loadAgentSource, readAgentSource } from "../agent-source.ts"
import { agentStyles as styles, sourceStyles } from "../agent-styles.ts"
import {
	Agent,
	AgentCredentials,
	Draft,
	GetAgent,
	ListModels,
	RefreshModels,
} from "../effect-ui/AgentData.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { harnessLabels } from "../harness-labels.ts"
import { credentialLabels, isProviderCredentialId } from "../model-provider-credentials.ts"
import { signInSearch } from "../return-to.ts"
import { AgentToolFields } from "./AgentToolFields.ts"
import { ModeControl } from "./AgentSourceControls.ts"

const DraftReview = Component.lazy("AgentDraftReview", () =>
	import("./AgentDraftReview.ts").then(({ AgentDraftReview }) => AgentDraftReview),
)

const Source = Schema.Struct({
	text: Schema.String,
	error: Schema.NullOr(Schema.String),
	touched: Schema.Boolean,
	parsing: Schema.Boolean,
	lastValid: Schema.NullOr(Schema.String),
})
const DraftField = Html.ref("AgentForm.field", "input")
const Receipt = Schema.Struct({
	id: Schema.String,
	previous: Schema.Finite,
	signedOut: Schema.Boolean,
})
const Submission = Schema.Struct({ body: Schema.String, key: Schema.String })
const Editable = Schema.Literals(["name", "model", "description", "system"])
const Harness = Schema.Literals(AGENT_HARNESSES)
const Message = UiSchema.TaggedEnum({
	ChangedDraft: { draft: Draft },
	ChangedText: { field: Editable, value: Schema.String },
	ChangedHarness: { harness: Harness },
	ToggledRepliesOnly: { enabled: Schema.Boolean },
	ChangedCredential: { id: Schema.NullOr(Schema.String) },
	ChangedTestAccount: { row: Schema.String, account: Schema.NullOr(AgentTestAccount) },
	SelectedYaml: { open: Schema.Boolean },
	LoadedYaml: { text: Schema.String },
	FailedYaml: { error: Schema.String },
	ChangedYaml: { text: Schema.String },
	DiscardInvalidYaml: {},
	ParsedYaml: {
		text: Schema.String,
		draft: Schema.NullOr(Draft),
		error: Schema.NullOr(Schema.String),
	},
	FindModels: {},
	LoadModels: {},
	RetryModels: {},
	RefreshModelKeys: {},
	Submit: { test: Schema.Boolean },
	Cancel: {},
	Rebase: {},
	CheckLatest: {},
	CheckReceipt: {},
	Saved: { id: Schema.String, version: Schema.Finite },
	Accepted: { receipt: Receipt },
	Failed: {
		error: Schema.String,
		stale: Schema.Boolean,
		signedOut: Schema.Boolean,
		submission: Schema.NullOr(Submission),
	},
	Checked: { version: Schema.NullOr(Schema.Finite), signedOut: Schema.Boolean },
})
type Message = typeof Message.Type

const Events = UiSchema.TaggedEnum({ Saved: { id: Schema.String }, Cancelled: {} })

class LoadYaml extends Command.Service<LoadYaml>()("dashboard/LoadAgentFormYaml", {
	args: { draft: Draft, editing: Schema.Boolean },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ draft, editing }) =>
		Effect.promise(async () => {
			try {
				const [codec, { bodyOf, editSourceBody }] = await Promise.all([
					loadAgentSource(),
					import("../agent-draft-write.ts"),
				])
				return Message.LoadedYaml({
					text: codec.agentDefinitionYaml(editing ? editSourceBody(draft) : bodyOf(draft)),
				})
			} catch (error) {
				return Message.FailedYaml({ error: errorMessage(error) })
			}
		}),
	)
}

class ParseYaml extends Command.Service<ParseYaml>()("dashboard/ParseAgentFormYaml", {
	args: { text: Schema.String },
	success: Message,
	mode: "switch",
}) {
	static readonly layer = this.toLayer(({ text }) =>
		Effect.promise(async () => {
			try {
				const reading = readAgentSource(await loadAgentSource(), text)
				return Message.ParsedYaml({
					text,
					draft: reading.body === undefined ? null : draftOf(reading.body),
					error: reading.error ?? null,
				})
			} catch (error) {
				return Message.ParsedYaml({ text, draft: null, error: errorMessage(error) })
			}
		}),
	)
}

class WriteAgent extends Command.Service<WriteAgent>()("dashboard/WriteAgent", {
	args: {
		base: Schema.NullOr(Agent),
		draft: Draft,
		text: Schema.NullOr(Schema.String),
		previous: Schema.NullOr(Submission),
	},
	success: Message,
	invalidates: ({ base }) => [
		CatalogChanged,
		...(base === null ? [] : [GetAgent.entry({ id: base.id })]),
	],
}) {
	static readonly layer = this.toLayer(({ base, draft, text, previous }) =>
		Effect.promise(async () => {
			let submission = previous
			try {
				const { bodyOf, changesFrom, changesFromSource } = await import("../agent-draft-write.ts")
				const source =
					text === null ? undefined : (await loadAgentSource()).parseAgentDefinition(text)
				if (base === null) {
					const input = normalizeAgentCreateBody(source ?? bodyOf(draft))
					const body = JSON.stringify(input)
					const key = submission?.body === body ? submission.key : newIdempotencyKey()
					submission = { body, key }
					const agent = await agentWrites.create(input, key)
					return Message.Saved({ id: agent.id, version: 1 })
				}
				const changes =
					source === undefined ? changesFrom(base, draft) : changesFromSource(base, source)
				if (Object.keys(changes).length === 0) {
					return Message.Saved({ id: base.id, version: base.version })
				}
				await agentWrites.update(base.id, { version: base.version, ...changes })
				return Message.Saved({ id: base.id, version: base.version + 1 })
			} catch (error) {
				if (isAcceptedReceipt(error)) {
					return Message.Accepted({
						receipt: {
							id: error.id,
							previous: base?.version ?? 0,
							signedOut: isSignedOut(error.cause),
						},
					})
				}
				return Message.Failed({
					error: errorMessage(error),
					stale: error instanceof ApiError && error.status === 409,
					signedOut: isSignedOut(error),
					submission,
				})
			}
		}),
	)
}

class CheckReceipt extends Command.Service<CheckReceipt>()("dashboard/CheckAgentReceipt", {
	args: Receipt,
	success: Message,
	invalidates: ({ id }) => [GetAgent.entry({ id }), CatalogChanged],
}) {
	static readonly layer = this.toLayer(({ id, previous }) =>
		Effect.promise(async () => {
			try {
				const saved = await checkfu.agents.retrieve(id)
				return Message.Checked({
					version: saved.version > previous ? previous + 1 : null,
					signedOut: false,
				})
			} catch (error) {
				return Message.Checked({ version: null, signedOut: isSignedOut(error) })
			}
		}),
	)
}

class GetLatest extends Command.Service<GetLatest>()("dashboard/RefreshAgentForm", {
	args: { id: Schema.String },
	invalidates: ({ id }) => [GetAgent.entry({ id })],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

class RefreshModelKeys extends Command.Service<RefreshModelKeys>()("dashboard/RefreshModelKeys", {
	invalidates: () => [AgentCredentials.entry({})],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

class ReviewAgentDraft extends Query.Service<ReviewAgentDraft>()("dashboard/ReviewAgentDraft", {
	args: { base: Agent, draft: Draft, current: Agent },
	success: Schema.Struct({
		draft: Draft,
		overlapping: Schema.Array(Schema.String),
		orphaned: Schema.Array(Schema.String),
		conflictingToolNames: Schema.Array(Schema.String),
	}),
	error: CollectionError,
	staleTime: "Infinity",
	idleTimeToLive: "5 seconds",
}) {
	static readonly layer = this.toLayer(({ base, draft, current }) =>
		Effect.tryPromise({
			try: async () => (await import("../agent-rebase.ts")).rebase(base, draft, current),
			catch: collectionError,
		}),
	)
}

const FormModel = Schema.Struct({
	base: Schema.NullOr(Agent),
	draft: Draft,
	showYaml: Schema.Boolean,
	source: Schema.NullOr(Source),
	loadingYaml: Schema.Boolean,
	yamlError: Schema.NullOr(Schema.String),
	findingModels: Schema.Boolean,
	submission: Schema.NullOr(Submission),
	pending: Schema.Boolean,
	stale: Schema.Boolean,
	error: Schema.NullOr(Schema.String),
	receipt: Schema.NullOr(Receipt),
	testAccounts: AgentTestAccounts,
	testRun: Schema.NullOr(SessionTestAccounts),
})
type FormModel = typeof FormModel.Type
type Agent = typeof Agent.Type

const findTestAccounts = ({ draft, testAccounts }: FormModel): typeof SessionTestAccounts.Type =>
	draft.servers.flatMap(({ row, name, url }) => {
		const account = testAccounts[row]
		return account?.server_url === url
			? [{ server: name, vault_id: account.vault_id, credential_id: account.credential_id }]
			: []
	})

const testSessionPath = (id: string, version: number, accounts: typeof SessionTestAccounts.Type) =>
	hrefWith("/sessions/new", {
		agent: id,
		agent_version: version,
		mcp_accounts: JSON.stringify(accounts),
	})

const modelArgs = ({ draft }: FormModel) => ({
	search: draft.model.trim(),
	...(draft.harness === "" ? {} : { harness: draft.harness }),
})
const sourceInvalid = (source: FormModel["source"]) =>
	source !== null && (source.parsing || (source.touched && source.error !== null))
const needsReview = (model: FormModel, current: Agent | null) =>
	model.base !== null &&
	current !== null &&
	(current.archived_at !== null || current.version > model.base.version || model.stale)
const canSubmit = (model: FormModel, current: Agent | null, problems: DraftProblems) => {
	const { draft, source, showYaml } = model
	return (
		!model.pending &&
		model.receipt === null &&
		!needsReview(model, current) &&
		!sourceInvalid(source) &&
		problems.customTools.size === 0 &&
		(showYaml ? source !== null : draft.harness !== "" && !hasProblems(problems))
	)
}

export const AgentForm = Html.component({
	name: "AgentForm",
	props: Schema.Struct({ current: Schema.NullOr(Agent) }),
	model: FormModel,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		review: {
			query: ReviewAgentDraft,
			args: ({ model: { base, draft }, props: { current } }) =>
				base !== null &&
				current !== null &&
				current.version > base.version &&
				current.archived_at === null
					? { base, draft, current }
					: undefined,
			dropPrevious: true,
		},
		models: {
			query: ListModels,
			args: ({ model }) => (model.findingModels ? modelArgs(model) : undefined),
			dropPrevious: true,
		},
		keys: {
			query: AgentCredentials,
			args: ({ model }) => (model.draft.harness === "" ? undefined : {}),
		},
	},
})
	.make({
		init: ({ props }) => ({
			base: props.current,
			draft: props.current === null ? emptyDraft : draftOf(props.current),
			showYaml: false,
			source: null,
			loadingYaml: false,
			yamlError: null,
			findingModels: false,
			submission: null,
			pending: false,
			stale: false,
			error: null,
			receipt: null,
			testAccounts: {},
			testRun: null,
		}),
		update: {
			ChangedDraft: ($, { draft }) => $.evolve({ draft, source: null }),
			ChangedText: ($, { field, value }) =>
				$.evolve({
					draft: {
						...$.model.draft,
						[field]: value === "" && (field === "system" || field === "description") ? null : value,
					},
					source: null,
					findingModels: $.model.findingModels || field === "model",
				}),
			ChangedHarness: ($, { harness }) =>
				$.evolve({
					draft: { ...$.model.draft, harness },
					source: null,
				}),
			ToggledRepliesOnly: ($, { enabled }) =>
				$.evolve({ draft: { ...$.model.draft, repliesOnly: enabled }, source: null }),
			ChangedCredential: ($, { id }) =>
				$.evolve({ draft: { ...$.model.draft, modelCredential: id }, source: null }),
			SelectedYaml: ($, { open }) => {
				if (!open && sourceInvalid($.model.source)) {
					return $.model
				}
				const next = $.evolve({ showYaml: open })
				return !open || $.model.source !== null || $.model.loadingYaml
					? next
					: $.evolve({ showYaml: open, loadingYaml: true, yamlError: null }).run(
							LoadYaml.make({ draft: $.model.draft, editing: $.model.base !== null }),
						)
			},
			LoadedYaml: ($, { text }) =>
				$.evolve({
					loadingYaml: false,
					source: { text, touched: false, parsing: false, error: null, lastValid: null },
				}),
			FailedYaml: ($, { error }) => $.evolve({ loadingYaml: false, yamlError: error }),
			ChangedYaml: ($, { text }) =>
				$.evolve({
					source: {
						text,
						touched: true,
						parsing: true,
						error: null,
						lastValid: $.model.source?.lastValid ?? null,
					},
				}).run(ParseYaml.make({ text })),
			ParsedYaml: ($, { text, draft, error }) =>
				$.model.source?.text !== text
					? $.model
					: $.evolve({
							source: {
								text,
								touched: true,
								parsing: false,
								error,
								lastValid: draft === null ? $.model.source.lastValid : text,
							},
							...(draft === null ? {} : { draft }),
						}),
			DiscardInvalidYaml: ($) => {
				const { source } = $.model
				if (source === null || source.error === null) {
					return $.model
				}
				const { lastValid } = source
				return $.evolve({
					showYaml: false,
					source:
						lastValid === null
							? null
							: { text: lastValid, touched: true, parsing: false, error: null, lastValid },
				}).run(HtmlCommand.focus(DraftField.at("name"), () => Component.noop))
			},
			FindModels: ($) => $.evolve({ findingModels: true }),
			LoadModels: ($) => $.loadMore("models"),
			RetryModels: ($) =>
				valueOf($.queries.models)?.more._tag === "Failed"
					? $.loadMore("models")
					: $.run(RefreshModels.make(modelArgs($.model))),
			RefreshModelKeys: ($) => $.run(RefreshModelKeys.make()),
			Cancel: ($) => $.emit(Events.Cancelled()),
			ChangedTestAccount: ($, { row, account }) => {
				const entries = Object.entries($.model.testAccounts).filter(([key]) => key !== row)
				return $.evolve({
					testAccounts: Object.fromEntries(
						account === null ? entries : [...entries, [row, account]],
					),
				})
			},
			Submit: ($, { test }) => {
				const { base, draft, source, showYaml, submission } = $.model
				if (!canSubmit($.model, $.props.current, problemsOf(draft))) {
					return $.model
				}
				const text = showYaml || source?.touched === true ? (source?.text ?? null) : null
				return $.evolve({
					pending: true,
					error: null,
					testRun: test ? findTestAccounts($.model) : null,
				}).run(WriteAgent.make({ base, draft, text, previous: submission }))
			},
			Saved: ($, { id, version }) => {
				const { testRun } = $.model
				const saved = $.evolve({ pending: false, receipt: null, testRun: null })
				return testRun === null
					? saved.emit(Events.Saved({ id }))
					: saved.run(Navigate.make({ href: testSessionPath(id, version, testRun) }))
			},
			Accepted: ($, { receipt }) => $.evolve({ pending: false, receipt }),
			Failed: ($, { error, stale, signedOut, submission }) => {
				if (signedOut) {
					const target =
						$.model.base === null ? "/agents/new" : `/agents/${encodeURIComponent($.model.base.id)}`
					return $.evolve({ pending: false }).run(
						Navigate.make({ href: hrefWith("/sign-in", signInSearch(target)), replace: true }),
					)
				}
				return $.evolve({ pending: false, error, stale, submission })
			},
			CheckLatest: ($) =>
				$.model.base === null ? $.model : $.run(GetLatest.make({ id: $.model.base.id })),
			Rebase: ($) => {
				const { current } = $.props
				const { base, draft, source } = $.model
				const prepared = valueOf($.queries.review)
				return prepared === undefined ||
					$.queries.review.waiting ||
					base === null ||
					current === null ||
					current.version <= base.version ||
					current.archived_at !== null ||
					sourceInvalid(source) ||
					problemsOf(draft).customTools.size > 0
					? $.model
					: $.evolve({
							base: current,
							draft: prepared.draft,
							source: null,
							showYaml: false,
							stale: false,
							error: null,
						})
			},
			CheckReceipt: ($) =>
				$.model.receipt === null || $.model.pending
					? $.model
					: $.evolve({ pending: true }).run(CheckReceipt.make($.model.receipt)),
			Checked: ($, { version, signedOut }) => {
				const { receipt, testRun } = $.model
				if (receipt === null) {
					return $.evolve({ pending: false })
				}
				if (version === null) {
					return $.evolve({ pending: false, receipt: { ...receipt, signedOut } })
				}
				const saved = $.evolve({ pending: false, receipt: null, testRun: null })
				return testRun === null
					? saved.emit(Events.Saved({ id: receipt.id }))
					: saved.run(Navigate.make({ href: testSessionPath(receipt.id, version, testRun) }))
			},
		},
		view: (h, model) => {
			const { draft, base, showYaml, source, loadingYaml, yamlError, pending, receipt, error } =
				model
			const problems = problemsOf(draft)
			const blocked = pending || receipt !== null
			const review = needsReview(model, h.props.current)
			const unavailable = draft.harness === ""
			const suggestions = valueOf(h.queries.models)
			const keys = (valueOf(h.queries.keys) ?? []).filter(({ provider }) => provider !== "typesafe")
			const labelForCredential = credentialLabels(keys)
			const keysError = errorOf(h.queries.keys)
			const credential = draft.modelCredential ?? ""
			const staleCredential = credential !== "" && !keys.some(({ id }) => id === credential)
			const section = (title: string, ...fields: ReadonlyArray<View.Input<Message>>) =>
				h.section
					.attrs(sx(styles.formSection))
					.children(
						h.h2.attrs(sx(styles.sectionTitle)).children(title),
						h.div.attrs(sx(styles.fields)).children(...fields),
					)
			return h.form
				.attrs(sx(styles.form))
				.on("submit", Message.Submit({ test: false }))
				.children(
					receipt === null
						? null
						: Callout(h, "info", [
								h.p
									.attr("role", "status")
									.children(
										`Change accepted for ${receipt.id}. `,
										receipt.signedOut
											? "Sign in again before checking this change."
											: "The change is not visible yet.",
									),
								h.div.attrs(sx(styles.row)).children(
									Button(h, { size: "sm", variant: "outline" })
										.disabled(pending)
										.on("click", Message.CheckReceipt())
										.children(pending ? "Checking…" : "Check change"),
									receipt.signedOut
										? h.a
												.attrs({
													href: "/sign-in",
													target: "_blank",
													rel: "noopener noreferrer",
													...sx(ui.underlined),
												})
												.children("Sign in (new tab)")
										: null,
								),
							]),
					h.fieldset
						.attrs(sx(styles.fields))
						.disabled(blocked)
						.children(
							ModeControl(
								h,
								"Form",
								showYaml,
								loadingYaml || unavailable,
								sourceInvalid(source),
								(open) => Message.SelectedYaml({ open }),
							),
							showYaml
								? source === null
									? yamlError === null
										? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading YAML…")
										: Callout(h, "error", [yamlError])
									: Field(
											h,
											{
												id: "agent-definition",
												label: "Agent definition",
												description:
													"Paste YAML, JSON, or Markdown with YAML frontmatter. The same definition works with checkfu apply.",
												...(source.error === null ? {} : { error: source.error }),
											},
											(attrs) => [
												Textarea(h, { style: sourceStyles.editor, invalid: source.error !== null })
													.attrs({
														...attrs,
														rows: "12",
														spellcheck: "false",
														autocapitalize: "off",
													})
													.value(source.text)
													.on("input", ({ value }) => Message.ChangedYaml({ text: value })),
											],
										)
								: h.div.attrs(sx(styles.fields)).children(
										section(
											"Details",
											textField(h, "name", "Name", draft.name, true),
											textField(h, "description", "Description", draft.description ?? "", false),
										),
										section(
											"Runtime",
											Field(h, { id: "agent-harness", label: "Harness" }, (attrs) => [
												Select(h)
													.attrs(attrs)
													.value(draft.harness)
													.on("change", ({ value }) =>
														isAgentHarness(value)
															? Message.ChangedHarness({ harness: value })
															: undefined,
													)
													.children(
														unavailable
															? h.option
																	.attrs({ value: "", disabled: "" })
																	.children("Choose an available harness")
															: null,
														AGENT_HARNESSES.map((harness) =>
															h.option
																.key(harness)
																.attr("value", harness)
																.children(harnessLabels[harness]),
														),
													),
											]),
											Field(
												h,
												{
													id: "agent-model",
													label: "Model",
													description:
														draft.harness === "custom"
															? "Enter your harness model ID or choose a Checkfu-managed model."
															: "Choose a suggestion or enter a model ID configured for this deployment.",
												},
												(attrs) => [
													Input(h, { style: ui.code })
														.attrs({
															...attrs,
															required: "",
															autocomplete: "off",
															list: "agent-model-suggestions",
														})
														.value(draft.model)
														.on("focus", Message.FindModels())
														.on("input", ({ value }) =>
															Message.ChangedText({ field: "model", value }),
														),
												],
											),
											h.datalist
												.attr("id", "agent-model-suggestions")
												.children(
													suggestions?.items.map(({ id }) =>
														h.option.key(id).attr("value", id).children(id),
													),
												),
											errorOf(h.queries.models) !== undefined || suggestions?.more._tag === "Failed"
												? Callout(h, "error", [
														"Could not load model suggestions. ",
														Button(h, { variant: "outline", size: "sm" })
															.on("click", Message.RetryModels())
															.children("Retry"),
													])
												: suggestions === undefined || suggestions.more._tag === "End"
													? null
													: Button(h, { size: "sm", variant: "ghost" })
															.disabled(suggestions.more._tag === "Loading")
															.on("click", Message.LoadModels())
															.children("Load more models"),
											draft.harness === ""
												? null
												: Field(
														h,
														{
															id: "agent-model-credential",
															label: "Model credential",
															description:
																keysError === undefined
																	? draft.harness === "custom"
																		? "Use a saved key with a Checkfu-managed model."
																		: "Select a saved key for the model’s provider."
																	: "Provider credentials could not be loaded.",
														},
														(attrs) => [
															Select(h)
																.attrs(attrs)
																.value(credential)
																.on("change", ({ value }) =>
																	value === "" || isProviderCredentialId(value)
																		? Message.ChangedCredential({ id: value || null })
																		: undefined,
																)
																.children(
																	h.option.attr("value", "").children("Deployment credentials"),
																	staleCredential
																		? h.option
																				.attr("value", credential)
																				.children("Unavailable credential")
																		: null,
																	keys.map((entry) =>
																		h.option
																			.key(entry.id)
																			.attr("value", entry.id)
																			.children(labelForCredential(entry)),
																	),
																),
															h.div.children(
																h.a
																	.attrs({
																		href: "/vaults#provider-credentials",
																		target: "_blank",
																		rel: "noopener",
																		...sx(ui.link),
																	})
																	.children("Manage provider keys (new tab)"),
																Button(h, { type: "button", size: "sm", variant: "ghost" })
																	.disabled(h.queries.keys.waiting)
																	.on("click", Message.RefreshModelKeys())
																	.children("Refresh keys"),
															),
														],
													),
										),
										section(
											"Instructions",
											Field(h, { id: "agent-system", label: "System prompt" }, (attrs) => [
												Textarea(h)
													.attrs({ ...attrs, rows: "8" })
													.value(draft.system ?? "")
													.on("input", ({ value }) =>
														Message.ChangedText({ field: "system", value }),
													),
											]),
										),
										section(
											"Tools",
											Field(
												h,
												{
													id: "agent-replies-only",
													label: "Replies only",
													description:
														"Restrict this version to replies. Tool settings stay saved.",
												},
												(attrs) => [
													h.input
														.attrs({ type: "checkbox", ...attrs })
														.checked(draft.repliesOnly)
														.on("change", ({ checked }) =>
															Message.ToggledRepliesOnly({ enabled: checked }),
														),
												],
											),
											...AgentToolFields(
												h,
												draft,
												problems,
												(draft) => Message.ChangedDraft({ draft }),
												{
													accounts: model.testAccounts,
													choose: (row, account) => Message.ChangedTestAccount({ row, account }),
												},
											),
										),
									),
							showYaml && source !== null && source.error !== null
								? h.div
										.attrs(sx(styles.row))
										.children(
											Button(h, { type: "button", size: "sm", variant: "outline" })
												.on("click", Message.DiscardInvalidYaml())
												.children("Discard invalid YAML"),
											h.p.attrs(sx(ui.hint)).children("Return to your last valid draft."),
										)
								: null,
							error === null || receipt !== null || review ? null : Callout(h, "error", [error]),
							review && h.props.current !== null && base !== null
								? DraftReview(h, {
										props: {
											current: h.props.current,
											baseVersion: base.version,
											invalidSource: sourceInvalid(source),
											invalidTools: problems.customTools.size > 0,
											prepared: valueOf(h.queries.review) ?? null,
											problem: errorOf(h.queries.review)?.message ?? null,
										},
										onEmit: {
											CheckLatest: () => Message.CheckLatest(),
											Rebase: () => Message.Rebase(),
										},
									})
								: null,
							h.div.attrs(sx(styles.formActions)).children(
								base === null
									? null
									: Button(h, { variant: "ghost" })
											.on("click", Message.Cancel())
											.children("Cancel"),
								Button(h, { type: "submit" })
									.disabled(!canSubmit(model, h.props.current, problems))
									.children(base === null ? "Create agent" : "Save new version"),
								findTestAccounts(model).length > 0 &&
									!draft.repliesOnly &&
									Button(h, { type: "button", variant: "outline" })
										.disabled(!canSubmit(model, h.props.current, problems))
										.on("click", Message.Submit({ test: true }))
										.children(base === null ? "Create and test" : "Save and test"),
							),
						),
				)
		},
	})
	.pipe(
		Component.provide([
			AgentCredentials.layer,
			RefreshModelKeys.layer,
			ListModels.layer,
			RefreshModels.layer,
			LoadYaml.layer,
			ParseYaml.layer,
			WriteAgent.layer,
			CheckReceipt.layer,
			GetLatest.layer,
			ReviewAgentDraft.layer,
		]),
	)

function textField(
	h: Html.H<Message>,
	field: "name" | "model" | "description",
	label: string,
	value: string,
	required: boolean,
	description?: string,
) {
	return Field(
		h,
		{ id: `agent-${field}`, label, ...(description === undefined ? {} : { description }) },
		(attrs) => [
			Input(h)
				.ref(DraftField.at(field))
				.attrs({ ...attrs, required: required ? "" : undefined })
				.value(value)
				.on("input", ({ value }) => Message.ChangedText({ field, value })),
		],
	)
}
