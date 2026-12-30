import { ReadRole, mayAdminister } from "../effect-ui/WorkspaceRole.ts"
import { AgentTestAccount, AgentTestAccounts, SessionTestAccounts } from "../agent-test-setup.ts"
import { CatalogChanged, CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { HOST_CREDENTIAL_PROVIDER } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Mount, Query, Subscription, UiSchema } from "effect/ui"
import type { View } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { Effect, Schema, Stream } from "effect"
import { errorMessage } from "../api.ts"
import {
	draftOf,
	serverOf,
	newServer,
	emptyDraft,
	hasProblems,
	problemsOf,
	same,
	workspaceToolIssue,
	modelArgs,
} from "../agent-draft.ts"
import type { DuplicateCheck } from "../agent-draft.ts"
import {
	discardAgentCreateDraft,
	openAgentCreateDraft,
	rememberAgentCreateDraft,
} from "../agent-create-draft.ts"
import { agentStyles as styles } from "../agent-styles.ts"
import {
	Agent,
	AgentCredentials,
	Draft,
	GetAgent,
	ListModels,
	RefreshModelKeys,
	RefreshModels,
} from "../effect-ui/AgentData.ts"
import { ReasoningEffort } from "../effect-ui/AgentReads.ts"
import { checksFailed } from "../effect-ui/checksFailed.ts"
import { AfterSave, holdDraft } from "../effect-ui/DraftGuard.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { agentEffortLabels } from "../effort-labels.ts"
import { AgentToolFields } from "./AgentToolFields.ts"
import { ModeControl } from "./AgentSourceControls.ts"
import { providerKeySetup } from "./ProviderKeySetup.ts"

const AgentStarters = Component.lazy("AgentStarters", () =>
	import("./AgentStarters.ts").then((module) => module.AgentStarters),
)
const PublishDraft = Component.lazy("AgentPublish", () =>
	import("./AgentPublish.ts").then(({ AgentPublish }) => AgentPublish),
)
const DraftReview = Component.lazy("AgentDraftReview", () =>
	import("./AgentDraftReview.ts").then(({ AgentDraftReview }) => AgentDraftReview),
)
const SignIn = Component.lazy("AgentSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)
const AgentModelCredential = Component.lazy("AgentModelCredential", () =>
	import("./AgentModelCredential.ts").then(({ AgentModelCredential }) => AgentModelCredential),
)
const loadDefinitionEditor = () => import("./AgentDefinitionEditor.ts")
const loadAgentWrite = () => import("../agent-form-write.ts")
const DefinitionEditor = Component.lazy("AgentDefinitionEditor", () =>
	loadDefinitionEditor().then(({ AgentDefinitionEditor }) => AgentDefinitionEditor),
)

const Source = Schema.Struct({
	text: Schema.String,
	error: Schema.NullOr(Schema.String),
	touched: Schema.Boolean,
	parsing: Schema.Boolean,
	lastValid: Schema.NullOr(Schema.String),
})
const DraftField = Html.ref("AgentForm.field", "input")
const SaveButton = Html.ref("AgentForm.save", "button")
const TestButton = Html.ref("AgentForm.test", "button")
const Submission = Schema.Struct({ body: Schema.String, key: Schema.String })
const DraftSnapshot = Schema.Struct({
	draft: Draft,
	source: Schema.NullOr(Source),
	showYaml: Schema.Boolean,
	testAccounts: AgentTestAccounts,
})
export type AgentCreateDraft = typeof DraftSnapshot.Type
export type AgentCreateSubmission = typeof Submission.Type
const SaveAction = Schema.Literals(["save", "test", "draft", "publish"])
export type AgentSaveAction = typeof SaveAction.Type
const Editable = Schema.Literals(["name", "model", "description", "system"])
const EditState = { dirty: Schema.Boolean, pending: Schema.Boolean, signedOut: Schema.Boolean }
const Message = UiSchema.TaggedEnum({
	OpenedCreateDraft: {
		ticket: Schema.NullOr(Schema.Int),
		scope: Schema.NullOr(Schema.String),
		draft: Schema.NullOr(DraftSnapshot),
		submission: Schema.NullOr(Submission),
	},
	DiscardCreateDraft: {},
	ChoosePreset: {},
	ChangedDraft: { draft: Draft },
	ChangedText: { field: Editable, value: Schema.String },
	ChangedGitIdentity: { name: Schema.String, email: Schema.String },
	ClearFallbacks: {},
	ChangedEffort: { effort: Schema.NullOr(ReasoningEffort) },
	ToggledRepliesOnly: { enabled: Schema.Boolean },
	ToggledOpenApi: {},
	ChangedCredential: { id: Schema.UndefinedOr(Schema.NullOr(Schema.String)) },
	AddCredential: {},
	CloseCredential: { id: Schema.NullOr(Schema.String) },
	CredentialFocusRestored: {},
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
	RetryDuplicateCheck: {},
	ChangedEdit: EditState,
	Submit: { action: SaveAction },
	Authenticated: {},
	Cancel: {},
	Rebase: {},
	CheckLatest: {},
	Saved: { id: Schema.String, version: Schema.Finite, committed: Schema.optionalKey(Agent) },
	Finished: {},
	Failed: {
		error: Schema.String,
		stale: Schema.Boolean,
		signedOut: Schema.Boolean,
		scope: Schema.NullOr(Schema.String),
		scopeChanged: Schema.Boolean,
		submission: Schema.NullOr(Submission),
	},
})
type Message = typeof Message.Type
export type AgentWriteResult = Extract<Message, { _tag: "Saved" | "Failed" }>

export const AgentEditorEventFields = {
	/** The edit was saved, or discarded to leave the page. */
	Finished: {},
	Cancelled: {},
	ChangedCreate: { pending: Schema.Boolean },
	ChangedEdit: EditState,
}
export const AgentEditorEvents = UiSchema.TaggedEnum(AgentEditorEventFields)

class OpenCreateDraft extends Command.Service<OpenCreateDraft>()("dashboard/OpenAgentCreateDraft", {
	success: Message,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.promise(async (signal) => {
			try {
				const { readDashboardScope } = await import("../dashboard-write-scope.ts")
				const scope = await readDashboardScope(signal)
				if (!signal.aborted) {
					return Message.OpenedCreateDraft({ scope, ...openAgentCreateDraft(scope) })
				}
			} catch {
				// A fresh form still works when the draft scope cannot be verified.
			}
			return Message.OpenedCreateDraft({ ticket: null, scope: null, draft: null, submission: null })
		}),
	)
}

class ForgetCreateDraft extends Command.Service<ForgetCreateDraft>()(
	"dashboard/ForgetAgentCreateDraft",
	{
		args: { ticket: Schema.Int },
	},
) {
	static readonly layer = this.toLayer(({ ticket }) =>
		Effect.sync(() => discardAgentCreateDraft(ticket)),
	)
}

const RememberCreateDraft = Mount.make(
	"dashboard/RememberAgentCreateDraft",
	{ args: { ticket: Schema.Int, draft: Schema.NullOr(DraftSnapshot) } },
	(_element, _args, changes) =>
		Stream.runForEach(changes, ({ ticket, draft }) =>
			Effect.sync(() => rememberAgentCreateDraft(ticket, draft)),
		).pipe(Effect.as(Component.noop)),
)

class LoadYaml extends Command.Service<LoadYaml>()("dashboard/LoadAgentFormYaml", {
	args: { draft: Draft, editing: Schema.Boolean },
	success: Message,
}) {
	static readonly layer = this.toLayer(({ draft, editing }) =>
		Effect.promise(async () => {
			try {
				return Message.LoadedYaml({
					text: await (await loadDefinitionEditor()).formYaml(draft, editing),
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
				return Message.ParsedYaml({
					text,
					...(await (await loadDefinitionEditor()).parseFormYaml(text)),
				})
			} catch (error) {
				return Message.ParsedYaml({ text, draft: null, error: errorMessage(error) })
			}
		}),
	)
}

class WriteAgent extends Command.Service<WriteAgent>()("dashboard/WriteAgent", {
	args: {
		action: SaveAction,
		base: Schema.NullOr(Agent),
		draft: Draft,
		text: Schema.NullOr(Schema.String),
		previous: Schema.NullOr(Submission),
		retain: Schema.NullOr(Schema.Struct({ ticket: Schema.Int, snapshot: DraftSnapshot })),
		scope: Schema.NullOr(Schema.String),
	},
	success: Message,
	invalidates: ({ base }) => (base === null ? [] : [GetAgent.entry({ id: base.id })]),
	writes: (result) =>
		result._tag === "Saved" && result.committed !== undefined
			? [GetAgent.set({ id: result.id }, result.committed)]
			: [],
}) {
	static readonly layer = this.toLayer((args) =>
		Effect.promise(async (signal) => {
			try {
				return await (await loadAgentWrite()).writeAgent(args, signal)
			} catch (error) {
				return Message.Failed({
					error: errorMessage(error),
					stale: false,
					signedOut: false,
					scope: args.scope,
					scopeChanged: false,
					submission: args.previous,
				})
			}
		}),
	)
}

class GetLatest extends Command.Service<GetLatest>()("dashboard/RefreshAgentForm", {
	args: { id: Schema.String, saved: Schema.optionalKey(Schema.Boolean) },
	invalidates: ({ id, saved }) => (saved ? [CatalogChanged] : [GetAgent.entry({ id })]),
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

const isDuplicateCheck = (value: unknown): value is DuplicateCheck => typeof value === "function"

/** Finds a member that a custom tool's schema holds twice. Its JSON scanner loads only for a custom tool. */
class LoadDuplicateCheck extends Query.Service<LoadDuplicateCheck>()("dashboard/DuplicateCheck", {
	success: Schema.declare(isDuplicateCheck),
	error: CollectionError,
	staleTime: "Infinity",
	idleTimeToLive: "Infinity",
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async () => (await import("@checkfu/authoring/json-members")).duplicateJsonMember,
			catch: collectionError,
		}),
	)
}
class RetryDuplicateCheck extends Command.Service<RetryDuplicateCheck>()(
	"dashboard/RetryDuplicateCheck",
	{ invalidates: () => [LoadDuplicateCheck.entry({})] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
type LoadedDuplicateCheck = Component.QueryResultOf<Component.QueryOne<typeof LoadDuplicateCheck>>

const FormModel = Schema.Struct({
	base: Schema.NullOr(Agent),
	opened: Draft,
	draft: Draft,
	showYaml: Schema.Boolean,
	showOpenApi: Schema.Boolean,
	choosing: Schema.Boolean,
	source: Schema.NullOr(Source),
	loadingYaml: Schema.Boolean,
	yamlError: Schema.NullOr(Schema.String),
	findingModels: Schema.Boolean,
	submission: Schema.NullOr(Submission),
	scope: Schema.NullOr(Schema.String),
	scopeChanged: Schema.Boolean,
	openingDraft: Schema.Boolean,
	draftTicket: Schema.NullOr(Schema.Int),
	draftRestored: Schema.Boolean,
	retried: Schema.Boolean,
	signInRequired: Schema.Boolean,
	credentialEditor: Schema.Literals(["closed", "open", "returning"]),
	pending: Schema.Boolean,
	saved: Schema.Boolean,
	stale: Schema.Boolean,
	error: Schema.NullOr(Schema.String),
	testAccounts: AgentTestAccounts,
	testRun: Schema.NullOr(SessionTestAccounts),
})
type FormModel = typeof FormModel.Type
type Agent = typeof Agent.Type

const draftSnapshot = ({ draft, source, showYaml, testAccounts }: FormModel): AgentCreateDraft => ({
	draft,
	source,
	showYaml: source !== null && showYaml,
	testAccounts,
})

const hasCreateDraft = ({ draft, source, testAccounts }: FormModel) =>
	source?.touched === true || Object.keys(testAccounts).length > 0 || !same(draft, emptyDraft)

// Parsing YAML gives the form new row ids. Only an unchanged server can keep its account.
const accountsAfterYaml = (
	{ draft, testAccounts }: FormModel,
	next: typeof Draft.Type,
): typeof AgentTestAccounts.Type =>
	Object.fromEntries(
		next.servers.flatMap((server) => {
			const { name } = serverOf(server, true)
			const previous = draft.servers.filter((item) => serverOf(item, true).name === name)
			const original = previous[0]
			if (
				previous.length !== 1 ||
				original === undefined ||
				original.url !== server.url ||
				next.servers.some((item) => item !== server && serverOf(item, true).name === name)
			) {
				return []
			}
			const account = testAccounts[original.row]
			return account?.server_url === server.url ? [[server.row, account] as const] : []
		}),
	)

const findTestAccounts = ({ draft, testAccounts }: FormModel): typeof SessionTestAccounts.Type =>
	draft.repliesOnly
		? []
		: draft.servers.flatMap((server) => {
				const { name } = serverOf(server, true)
				const { row, url } = server
				const account = testAccounts[row]
				return account?.server_url === url
					? [{ server: name, vault_id: account.vault_id, credential_id: account.credential_id }]
					: []
			})

export const testSessionPath = (
	id: string,
	version: number,
	accounts: typeof SessionTestAccounts.Type,
) =>
	hrefWith("/sessions/new", {
		agent: id,
		agent_version: version,
		...(accounts.length === 0 ? {} : { mcp_accounts: JSON.stringify(accounts) }),
	})

const sourceInvalid = (source: FormModel["source"]) =>
	source !== null && (source.parsing || (source.touched && source.error !== null))
const superseded = (base: Agent, current: Agent) =>
	current.archived_at !== null || current.version > base.version
const needsReview = (model: FormModel, current: Agent | null) =>
	model.base !== null && current !== null && (superseded(model.base, current) || model.stale)
const BindingSetup = Schema.Struct({
	draft: Draft,
	testAccounts: AgentTestAccounts,
})

const edited = ({ base, opened, source, draft }: FormModel) =>
	source?.touched === true || !same(draft, base === null ? opened : draftOf(base))

const canPublish = (model: FormModel, current: Agent | null) =>
	model.base !== null &&
	model.base.draft !== null &&
	current !== null &&
	!model.pending &&
	!model.scopeChanged &&
	!needsReview(model, current) &&
	!edited(model) &&
	same(model.base.draft, current.draft)

const uncheckedTools = ({ draft }: FormModel, check: LoadedDuplicateCheck) =>
	draft.customTools.length > 0 && valueOf(check) === undefined

const canSubmit = (model: FormModel, current: Agent | null, check: LoadedDuplicateCheck) => {
	const { draft, source, showYaml } = model
	const problems = problemsOf(draft, valueOf(check))
	return (
		!model.pending &&
		model.credentialEditor !== "open" &&
		!model.scopeChanged &&
		!needsReview(model, current) &&
		!sourceInvalid(source) &&
		!uncheckedTools(model, check) &&
		problems.customTools.size === 0 &&
		(showYaml ? source !== null : !hasProblems(problems) && workspaceToolIssue(draft) === null)
	)
}

export const AgentForm = Html.component({
	name: "AgentForm",
	props: Schema.Struct({
		current: Schema.NullOr(Agent),
		bindingSetup: Schema.optionalKey(BindingSetup),
		create: Schema.optionalKey(Schema.Boolean),
		server: Schema.optional(Schema.String),
		api: Schema.optional(Schema.String),
		/** Where a saved edit goes. Without it the edit only closes. */
		returnTo: Schema.optionalKey(Schema.String),
	}),
	model: FormModel,
	message: Message,
	events: AgentEditorEvents,
	restore: false,
	queries: {
		role: { query: ReadRole, args: () => ({ visit: 0 }), restore: false },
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
			args: () => ({}),
		},
		duplicates: {
			query: LoadDuplicateCheck,
			args: ({ model }) => (model.draft.customTools.length > 0 ? {} : undefined),
		},
	},
})
	.make({
		init: ($) => {
			const { props } = $
			const openingDraft =
				props.create === true && props.server === undefined && props.api === undefined
			const server = URL.parse(props.server ?? "")
			const initialDraft =
				server?.protocol === "https:" && !server.username && !server.password && !server.hash
					? { ...emptyDraft, servers: [{ ...newServer(), name: "mcp", url: server.href }] }
					: emptyDraft
			const opened =
				props.bindingSetup?.draft ??
				(props.current === null ? initialDraft : draftOf(props.current))
			const initial: FormModel = {
				base: props.current,
				opened,
				draft: opened,
				showYaml: false,
				showOpenApi: props.api !== undefined,
				choosing: false,
				source: null,
				loadingYaml: false,
				yamlError: null,
				findingModels: false,
				submission: null,
				scope: null,
				scopeChanged: false,
				openingDraft,
				draftTicket: null,
				draftRestored: false,
				retried: false,
				signInRequired: false,
				credentialEditor: "closed",
				pending: false,
				saved: false,
				stale: false,
				error: null,
				testAccounts: props.bindingSetup?.testAccounts ?? {},
				testRun: null,
			}
			return openingDraft ? $.set(initial).run(OpenCreateDraft.make()) : initial
		},
		subscriptions: ({ model }) => {
			const { base, openingDraft, draftTicket, pending, saved, signInRequired } = model
			// A create draft with a ticket is kept when the page is left.
			if (base === null && (openingDraft || draftTicket !== null)) {
				return []
			}
			const dirty = edited(model)
			return [
				!saved &&
					(dirty || pending) &&
					holdDraft(base?.id ?? "new-agent", { resource: "agent", saving: pending }, () =>
						Message.Finished(),
					),
				Subscription.make(
					"agent-editor-changes",
					[dirty, pending, signInRequired] as const,
					([dirty, pending, signedOut]) =>
						Stream.succeed(Message.ChangedEdit({ dirty, pending, signedOut })),
				),
			]
		},
		update: {
			OpenedCreateDraft: ($, { ticket, scope, draft, submission }) => {
				const next = $.evolve({
					openingDraft: false,
					draftTicket: ticket,
					draftRestored: draft !== null,
					scope,
					submission,
					...(draft ?? {}),
				})
				return draft?.source?.parsing === true
					? next.run(ParseYaml.make({ text: draft.source.text }))
					: next
			},
			DiscardCreateDraft: ($) => {
				const { draftTicket } = $.model
				if (draftTicket === null || $.model.pending || $.model.submission !== null) {
					return $.model
				}
				return $.evolve({
					draft: emptyDraft,
					source: null,
					showYaml: false,
					showOpenApi: false,
					draftRestored: false,
					findingModels: false,
					error: null,
					testAccounts: {},
				}).run(
					ForgetCreateDraft.make({ ticket: draftTicket }),
					HtmlCommand.focus(DraftField.at("name"), () => Component.noop),
				)
			},
			ChoosePreset: ($) => $.evolve({ choosing: true }),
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
			ChangedGitIdentity: ($, { name, email }) =>
				$.evolve({
					draft: {
						...$.model.draft,
						gitIdentity: name === "" && email === "" ? undefined : { name, email },
					},
					source: null,
				}),
			ClearFallbacks: ($) =>
				$.evolve({ draft: { ...$.model.draft, modelFallbacks: [] }, source: null }),
			ChangedEffort: ($, { effort }) =>
				$.evolve({
					draft: {
						...$.model.draft,
						modelEffort: effort ?? ($.model.base === null ? undefined : null),
					},
					source: null,
				}),
			ToggledRepliesOnly: ($, { enabled }) =>
				$.evolve({ draft: { ...$.model.draft, repliesOnly: enabled }, source: null }),
			ToggledOpenApi: ($) => $.evolve({ showOpenApi: !$.model.showOpenApi }),
			ChangedCredential: ($, { id }) =>
				$.evolve({ draft: { ...$.model.draft, modelCredential: id }, source: null }),
			AddCredential: ($) => $.evolve({ credentialEditor: "open" }),
			CredentialFocusRestored: ($) =>
				$.model.credentialEditor === "returning"
					? $.evolve({ credentialEditor: "closed" })
					: $.model,
			CloseCredential: ($, { id }) => {
				const next = $.evolve({ credentialEditor: "returning" })
				return id === null
					? next
					: next
							.evolve({ draft: { ...$.model.draft, modelCredential: id }, source: null })
							.run(RefreshModelKeys.make())
			},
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
							...(draft === null
								? {}
								: {
										testAccounts: accountsAfterYaml($.model, draft),
										draft: {
											...draft,
											modelFallbacks: draft.modelFallbacks ?? $.model.base?.model.fallbacks,
											modelEffort:
												draft.modelEffort === undefined
													? $.model.base?.model.effort
													: draft.modelEffort,
										},
									}),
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
			RetryDuplicateCheck: ($) => $.evolve({ retried: true }).run(RetryDuplicateCheck.make()),
			RefreshModelKeys: ($) => $.run(RefreshModelKeys.make()),
			ChangedEdit: ($, { dirty, pending, signedOut }) =>
				$.emit(AgentEditorEvents.ChangedEdit({ dirty, pending, signedOut })),
			Cancel: ($) => $.emit(AgentEditorEvents.Cancelled()),
			ChangedTestAccount: ($, { row, account }) => {
				const entries = Object.entries($.model.testAccounts).filter(([key]) => key !== row)
				return $.evolve({
					testAccounts: Object.fromEntries(
						account === null ? entries : [...entries, [row, account]],
					),
				})
			},
			Submit: ($, { action }) => {
				const { base, draft, source, showYaml, submission, scope, draftTicket } = $.model
				if (
					action === "publish"
						? !canPublish($.model, $.props.current)
						: !canSubmit($.model, $.props.current, $.queries.duplicates)
				) {
					return $.model
				}

				const text =
					action !== "publish" && (showYaml || source?.touched === true)
						? (source?.text ?? null)
						: null
				const saving = $.evolve({
					pending: true,
					error: null,
					testRun: action === "test" ? findTestAccounts($.model) : null,
				}).run(
					WriteAgent.make({
						action,
						base,
						draft,
						text,
						previous: submission,
						scope,
						retain:
							draftTicket === null
								? null
								: { ticket: draftTicket, snapshot: draftSnapshot($.model) },
					}),
				)
				return base === null
					? saving.emit(AgentEditorEvents.ChangedCreate({ pending: true }))
					: saving
			},
			Saved: ($, { id, version }) => {
				const { base, testRun } = $.model
				const next =
					testRun !== null
						? { href: testSessionPath(id, version, testRun) }
						: base === null
							? { href: `/agents/${encodeURIComponent(id)}` }
							: $.props.returnTo === undefined
								? {}
								: { href: $.props.returnTo, replace: true }
				return $.evolve({ pending: false, testRun: null, saved: true }).run(
					GetLatest.make({ id, saved: true }),
					AfterSave.make({ key: base?.id ?? "new-agent", ...next }).pipe(
						Command.map(() => Message.Finished()),
					),
				)
			},
			Finished: ($) => $.emit(AgentEditorEvents.Finished()),
			Authenticated: ($) => {
				const button = $.model.testRun === null ? SaveButton : TestButton
				return $.evolve({ signInRequired: false }).run(
					HtmlCommand.focus(button, () => Component.noop),
				)
			},
			Failed: ($, { error, stale, signedOut, scope, scopeChanged, submission }) => {
				const next = $.evolve({
					pending: false,
					error: signedOut ? null : error,
					stale,
					submission,
					scope,
					scopeChanged,
					signInRequired: signedOut,
				})
				const { base } = $.model
				if (stale && base !== null) {
					return next.run(GetLatest.make({ id: base.id }))
				}
				return base === null && submission === null && !signedOut
					? next.emit(AgentEditorEvents.ChangedCreate({ pending: false }))
					: next
			},
			CheckLatest: ($) =>
				$.model.base === null
					? $.model
					: $.evolve({ stale: false }).run(GetLatest.make({ id: $.model.base.id })),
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
					uncheckedTools($.model, $.queries.duplicates) ||
					problemsOf(draft, valueOf($.queries.duplicates)).customTools.size > 0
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
		},
		view: (h, model) => {
			const { draft, base, showYaml, source, loadingYaml, yamlError, pending, error, draftTicket } =
				model
			const fallback = (result: { readonly _tag: string }) =>
				result._tag === "Failure"
					? h.p.attr("role", "alert").children("Could not load the editor.")
					: h.p.attr("role", "status").children("Loading editor…")
			if (model.openingDraft) {
				return h.p.attr("role", "status").children("Opening editor…")
			}
			if (model.signInRequired) {
				return h.div.attrs(sx(styles.form)).children(
					h.p
						.attrs(sx(ui.body))
						.children("Your draft is still here. Sign in again to finish saving."),
					SignIn(h, {
						props: { embedded: true },
						onEmit: { Authenticated: () => Message.Authenticated() },
						fallback,
					}),
				)
			}
			if (model.credentialEditor === "open") {
				return providerKeySetup(h, (id) => Message.CloseCredential({ id }))
			}
			const problems = problemsOf(draft, valueOf(h.queries.duplicates))
			const disabled = !canSubmit(model, h.props.current, h.queries.duplicates)
			const blocked = pending
			const unchecked = uncheckedTools(model, h.queries.duplicates)
			const checkFailed = unchecked && errorOf(h.queries.duplicates) !== undefined
			const hasDraft = draftTicket !== null && hasCreateDraft(model)
			const review = needsReview(model, h.props.current)
			const suggestions = valueOf(h.queries.models)
			const emptyModelCatalog =
				draft.model.trim() === "" &&
				!h.queries.models.waiting &&
				suggestions?.items.length === 0 &&
				suggestions.more._tag === "End"
			const keys = (valueOf(h.queries.keys) ?? []).filter(
				({ provider }) => provider !== HOST_CREDENTIAL_PROVIDER,
			)
			const keysError = errorOf(h.queries.keys)
			const section = (title: string, ...fields: ReadonlyArray<View.Input<Message>>) =>
				h.section
					.attrs(sx(styles.formSection, title === "Definition" && styles.formDefinition))
					.children(
						h.h2.attrs(sx(styles.sectionTitle)).children(title),
						h.div.attrs(sx(styles.fields)).children(...fields),
					)
			const form = h.form
			const editor =
				draftTicket === null
					? form
					: form.onMount(
							RememberCreateDraft({
								ticket: draftTicket,
								draft: hasDraft ? draftSnapshot(model) : null,
							}),
						)
			return editor
				.attrs(sx(styles.form))
				.on("submit", ({ fields }) =>
					Message.Submit({ action: fields.save_action === "test" ? "test" : "save" }),
				)
				.children(
					h.fieldset
						.attrs(sx(styles.fields))
						.disabled(blocked)
						.children(
							base === null || base.draft === null
								? null
								: PublishDraft(h, {
										props: {
											draft: base.draft,
											version: base.version,
											changed: !same(base.draft, h.props.current?.draft),
											disabled: !canPublish(model, h.props.current),
										},
										onEmit: { Publish: () => Message.Submit({ action: "publish" }) },
										fallback,
									}),
							model.draftRestored
								? h.p.attr("role", "status").attrs(sx(ui.hint)).children("Draft restored.")
								: null,
							ModeControl(h, "Form", showYaml, loadingYaml, sourceInvalid(source), (open) =>
								Message.SelectedYaml({ open }),
							),
							showYaml
								? source === null
									? yamlError === null
										? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading YAML…")
										: Callout(h, "error", [yamlError])
									: DefinitionEditor(h, {
											props: {
												text: source.text,
												error: source.error,
												copyable:
													!sourceInvalid(source) &&
													draft.name.trim() !== "" &&
													draft.model.trim() !== "",
											},
											onEmit: {
												Changed: Message.ChangedYaml,
												Discarded: () => Message.DiscardInvalidYaml(),
											},
											fallback,
										})
								: h.div.attrs(sx(styles.fields)).children(
										h.props.create && !h.props.api && !h.props.server
											? model.choosing
												? AgentStarters(h, {
														props: { draft, blocked },
														onEmit: { Picked: Message.ChangedDraft },
														fallback,
													})
												: same(draft, emptyDraft)
													? Button(h, { type: "button", variant: "outline" })
															.on("click", Message.ChoosePreset())
															.children("Choose a preset")
													: null
											: null,
										section(
											"Definition",
											h.div
												.attrs(sx(styles.fieldPair))
												.children(
													textField(h, "name", "Name", draft.name, true),
													textField(
														h,
														"description",
														"Description",
														draft.description ?? "",
														false,
													),
												),
											Field(h, { id: "agent-system", label: "System prompt" }, (attrs) => [
												Textarea(h, { style: styles.prompt })
													.attrs(attrs)
													.value(draft.system ?? "")
													.on("input", ({ value }) =>
														Message.ChangedText({ field: "system", value }),
													),
											]),
										),
										section(
											"Runtime",
											h.div.attrs(sx(styles.modelField)).children(
												Field(
													h,
													{
														id: "agent-model",
														label: "Model",
														description: "Choose a suggestion or enter a configured model ID.",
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
												emptyModelCatalog
													? h.p
															.attrs({ role: "status", ...sx(ui.controlHint) })
															.children(
																mayAdminister(h.queries.role)
																	? "No models found. Add a provider key, or enter a model ID."
																	: "No models found. Enter a model ID.",
															)
													: null,
												errorOf(h.queries.models) !== undefined ||
													suggestions?.more._tag === "Failed"
													? Callout(h, "error", [
															"Could not load model suggestions. ",
															Button(h, { variant: "outline", size: "sm" })
																.on("click", Message.RetryModels())
																.children("Try again"),
														])
													: suggestions === undefined || suggestions.more._tag === "End"
														? null
														: Button(h, { size: "sm", variant: "ghost" })
																.disabled(suggestions.more._tag === "Loading")
																.on("click", Message.LoadModels())
																.children("Load more models"),
											),
											Field(
												h,
												{
													id: "agent-model-effort",
													label: "Reasoning effort",
													description:
														"Higher effort can take longer. Models use the nearest supported level.",
												},
												(attrs) => [
													Select(h)
														.attrs(attrs)
														.value(draft.modelEffort ?? "")
														.on("change", ({ value }) => {
															const effort = ReasoningEffort.literals.find(
																(level) => level === value,
															)
															return effort === undefined && value !== ""
																? undefined
																: Message.ChangedEffort({ effort: effort ?? null })
														})
														.children(
															h.option.attr("value", "").children("Default"),
															ReasoningEffort.literals.map((effort) =>
																h.option
																	.key(effort)
																	.attr("value", effort)
																	.children(agentEffortLabels[effort]),
															),
														),
												],
											),
											draft.modelFallbacks === undefined || draft.modelFallbacks.length === 0
												? null
												: h.div.children(
														h.p
															.attrs(sx(ui.hint))
															.children(
																`If the primary model is unavailable, try ${draft.modelFallbacks.map(({ id }) => id).join(", ")} in order. Edit the list in YAML.`,
															),
														Button(h, { type: "button", size: "sm", variant: "outline" })
															.on("click", Message.ClearFallbacks())
															.children("Remove backup models"),
													),
											AgentModelCredential(h, {
												props: {
													canAdd: mayAdminister(h.queries.role),
													selected: draft.modelCredential,
													creating: base === null,
													model: draft.model,
													keys,
													waiting: h.queries.keys.waiting,
													loadFailed: keysError !== undefined,
													restoreFocus: model.credentialEditor === "returning",
												},
												onEmit: {
													Changed: Message.ChangedCredential,
													Refresh: () => Message.RefreshModelKeys(),
													Add: () => Message.AddCredential(),
													Focused: () => Message.CredentialFocusRestored(),
												},
												fallback,
											}),
										),
										section(
											"Commits",
											h.div.attrs(sx(styles.fieldPair)).children(
												Field(
													h,
													{
														id: "agent-git-name",
														label: "Author name",
														description: "Leave both empty to commit as Checkfu.",
													},
													(attrs) => [
														Input(h)
															.attrs(attrs)
															.value(draft.gitIdentity?.name ?? "")
															.on("input", ({ value }) =>
																Message.ChangedGitIdentity({
																	name: value,
																	email: draft.gitIdentity?.email ?? "",
																}),
															),
													],
												),
												Field(h, { id: "agent-git-email", label: "Author email" }, (attrs) => [
													Input(h)
														.attrs({ ...attrs, type: "email" })
														.value(draft.gitIdentity?.email ?? "")
														.on("input", ({ value }) =>
															Message.ChangedGitIdentity({
																name: draft.gitIdentity?.name ?? "",
																email: value,
															}),
														),
												]),
											),
										),
										section(
											"Tools",
											Field(
												h,
												{
													id: "agent-replies-only",
													label: "Replies only",
													description:
														draft.builtins === undefined
															? "Restrict this version to replies. Tool settings stay saved."
															: "Replies only. Reset workspace tool policies before saving.",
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
												{
													visible: model.showOpenApi,
													toggle: Message.ToggledOpenApi(),
													service: h.props.api,
												},
											),
										),
									),
							error === null ||
								(base !== null && h.props.current !== null && superseded(base, h.props.current))
								? null
								: Callout(h, "error", [error]),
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
							checkFailed
								? checksFailed(
										h,
										{
											waiting: h.queries.duplicates.waiting,
											retried: model.retried,
										},
										Message.RetryDuplicateCheck(),
									)
								: null,
							h.div.attrs({ "data-form-buttons": "", ...sx(styles.formActions) }).children(
								unchecked && !checkFailed
									? h.span.attr("role", "status").children("Checking custom tools…")
									: null,
								base === null && hasDraft && model.submission === null
									? Button(h, { variant: "ghost" })
											.on("click", Message.DiscardCreateDraft())
											.children("Discard draft")
									: null,
								Button(h, { variant: "ghost" })
									.disabled(blocked)
									.on("click", Message.Cancel())
									.children(base === null && hasDraft ? "Keep draft and close" : "Cancel"),
								base === null
									? null
									: Button(h, { type: "button", variant: "outline" })
											.disabled(!edited(model) || disabled)
											.on("click", Message.Submit({ action: "draft" }))
											.children("Save draft"),
								Button(h, { type: "submit" })
									.ref(SaveButton)
									.disabled(disabled)
									.children(base === null ? "Create agent" : "Save new version"),
								Button(h, { type: "submit", variant: "outline" })
									.attrs({ name: "save_action", value: "test" })
									.ref(TestButton)
									.disabled(disabled)
									.children(base === null ? "Create and test" : "Save and test"),
							),
						),
				)
		},
	})
	.pipe(
		Component.provide([
			ReadRole.layer,
			AgentCredentials.layer,
			LoadDuplicateCheck.layer,
			RetryDuplicateCheck.layer,
			RefreshModelKeys.layer,
			ListModels.layer,
			RefreshModels.layer,
			OpenCreateDraft.layer,
			ForgetCreateDraft.layer,
			LoadYaml.layer,
			ParseYaml.layer,
			WriteAgent.layer,

			AfterSave.layer,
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
