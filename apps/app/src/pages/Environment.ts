import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { catalogOrigin } from "../catalog-navigation.ts"
import { environmentWrites } from "../resource-writes-api.ts"
import { Chip, Description, DescriptionList, PageHeader } from "@checkfu/ui/collection"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { ResourceWarnings } from "../effect-ui/AgentReads.ts"
import { timeAgo } from "@checkfu/ui/format"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, screen, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Head, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { ApiError, checkfu, isSignedOut } from "../api.ts"
import { actionLink, CollectionError, collectionError, routeLink } from "../effect-ui/Collection.ts"
import { loadFailure } from "../effect-ui/LoadFailure.ts"
import {
	ArchiveFailure,
	archiveFailureOf,
	archiveFailureNotice,
} from "../effect-ui/ArchiveFailure.ts"
import { ConfirmAction } from "../effect-ui/ConfirmAction.ts"
import { draftDiscardDialog } from "../effect-ui/DraftDiscardDialog.ts"
import { AfterSave, holdDraft } from "../effect-ui/DraftGuard.ts"
import { hrefWith, Navigate, withAnchor } from "../effect-ui/Navigation.ts"
import {
	changesOf,
	draftOf,
	hostValues,
	MANAGERS,
	rebaseDraft,
	sameEnvironmentDraft,
	sameHosts,
	setupConflictsOf,
	setupNetworkingProblem,
} from "../environment-draft.ts"
import type { EnvironmentDraft } from "../environment-draft.ts"
import { signInSearch } from "../return-to.ts"
import { EnvironmentHostFields, NetworkAccess } from "./EnvironmentHostFields.ts"
import { EnvironmentSetupFields } from "./EnvironmentSetupFields.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const SignIn = Component.lazy("EnvironmentEditSignIn", () =>
	import("./SignIn.ts").then(({ SignIn }) => SignIn),
)
const RunnerSetup = Component.lazy("EnvironmentRunnerSetup", () =>
	import("./EnvironmentRunnerSetup.ts").then(
		({ EnvironmentRunnerSetup }) => EnvironmentRunnerSetup,
	),
)

const styles = stylex.create({
	root: { display: "contents" },
	form: { maxWidth: "42rem", display: "flex", flexDirection: "column", gap: space.xl },
	fields: { display: "flex", flexDirection: "column", gap: space.xl, minWidth: 0 },
	stack: {
		display: "flex",
		flexDirection: "column",
		gap: space.xl,
		borderTopWidth: 1,
		borderTopStyle: "solid",
		borderTopColor: color.border,
		paddingTop: space.xl,
	},
	check: { display: "flex", alignItems: "center", gap: space.md },
	actions: { display: "flex", flexWrap: "wrap", gap: space.md },
	review: { marginTop: space.lg, display: "flex", flexDirection: "column", gap: space.lg },
	choiceSection: {
		display: "flex",
		flexDirection: "column",
		gap: space.md,
		borderTopWidth: 1,
		borderTopStyle: "solid",
		borderTopColor: color.border,
		paddingTop: space.lg,
	},
	columns: {
		display: "grid",
		gap: space.md,
		gridTemplateColumns: { default: null, [screen.sm]: "repeat(2, minmax(0, 1fr))" },
	},
	choice: { minWidth: 0, display: "flex", flexDirection: "column", gap: space.xs },
	preview: {
		maxHeight: "10rem",
		overflow: "auto",
		fontFamily: font.mono,
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere",
	},
	preformatted: { fontFamily: font.mono, fontSize: font.control, whiteSpace: "pre-wrap" },
})

const Packages = Schema.Array(Schema.String)
const EnvironmentConfig = Schema.Struct({
	type: Schema.Literals(["cloud", "self_hosted"]),
	networking: Schema.Union([
		Schema.Struct({ type: Schema.Literal("unrestricted") }),
		Schema.Struct({
			type: Schema.Literal("limited"),
			allowed_hosts: Schema.Array(Schema.String),
			allow_mcp_servers: Schema.Boolean,
			allow_package_managers: Schema.Boolean,
		}),
	]),
	packages: Schema.optionalKey(
		Schema.Struct({
			apt: Schema.optionalKey(Packages),
			npm: Schema.optionalKey(Packages),
			pip: Schema.optionalKey(Packages),
			cargo: Schema.optionalKey(Packages),
			go: Schema.optionalKey(Packages),
		}),
	),
	env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	files: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				path: Schema.String,
				content: Schema.String,
				executable: Schema.optionalKey(Schema.Boolean),
			}),
		),
	),
	setup: Schema.optionalKey(
		Schema.Struct({
			script: Schema.optionalKey(Schema.String),
			steps: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						command: Schema.String,
						cwd: Schema.optionalKey(Schema.String),
						env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
					}),
				),
			),
		}),
	),
})
const Build = Schema.Union([
	Schema.Struct({
		state: Schema.Literal("never_built"),
		started_at: Schema.Null,
		finished_at: Schema.Null,
	}),
	Schema.Struct({
		state: Schema.Literal("pending"),
		started_at: Schema.String,
		finished_at: Schema.Null,
	}),
	Schema.Struct({
		state: Schema.Literal("ready"),
		started_at: Schema.String,
		finished_at: Schema.String,
	}),
	Schema.Struct({
		state: Schema.Literal("failed"),
		started_at: Schema.String,
		finished_at: Schema.String,
		error_code: Schema.String,
		log_tail: Schema.String,
	}),
])
const Environment = Schema.Struct({
	build: Schema.optionalKey(Build),
	id: Schema.String,
	type: Schema.Literal("environment"),
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	config: EnvironmentConfig,
	runner_key: Schema.NullOr(Schema.Struct({ created_at: Schema.String })),
	/** Null when no runner calls now; absent when the API could not ask. */
	runner: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				mounts: Schema.Array(
					Schema.Struct({
						name: Schema.String,
						access: Schema.Literals(["read_only", "read_write"]),
					}),
				),
				seen_at: Schema.String,
			}),
		),
	),
	version: Schema.Finite,
	metadata: Schema.Record(Schema.String, Schema.String),
	created_at: Schema.String,
	updated_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
	/** What this deployment cannot give the environment's sessions, such as the browser it asks for. */
	warnings: Schema.optionalKey(ResourceWarnings),
})
type Environment = typeof Environment.Type
const EnvironmentKey = Schema.Struct({ id: Schema.String })
const EnvironmentLocation = Schema.Struct({
	...EnvironmentKey.fields,
	limitedNetworking: Schema.optionalKey(Schema.Boolean),
	from: Schema.optionalKey(Schema.String),
})
const ArchiveTrigger = Html.ref("Environment.archiveTrigger", "button")
const EditTrigger = Html.ref("Environment.editTrigger", "button")
const EditorForm = Html.ref("Environment.editor", "form")
const archiveConfirmationId = "environment-archive-confirmation"
const Mode = Schema.Literals(["unrestricted", "limited"])
const SetupKey = Schema.Literals(["apt", "npm", "pip", "cargo", "go", "script"])
const Choice = Schema.Literals(["saved", "draft"])
const Draft = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	network: Schema.Struct({
		type: Mode,
		hosts: Schema.Array(Schema.Struct({ key: Schema.Finite, value: Schema.String })),
		mcp: Schema.Boolean,
		packageManagers: Schema.Boolean,
	}),
	setup: Schema.Struct({
		apt: Schema.String,
		npm: Schema.String,
		pip: Schema.String,
		cargo: Schema.String,
		go: Schema.String,
		script: Schema.String,
	}),
})
const Edit = Schema.Struct({
	base: Environment,
	draft: Draft,
	conflicted: Schema.Boolean,
	reviewedVersion: Schema.Finite,
	hosts: Schema.NullOr(Choice),
	setup: Schema.Struct({
		apt: Schema.optionalKey(Choice),
		npm: Schema.optionalKey(Choice),
		pip: Schema.optionalKey(Choice),
		cargo: Schema.optionalKey(Choice),
		go: Schema.optionalKey(Choice),
		script: Schema.optionalKey(Choice),
	}),
})
type Edit = typeof Edit.Type
const ReadStatus = Schema.Literals(["loading", "signed-out", "failed", "ready"])
const Recovery = Schema.NullOr(Schema.Literals(["sign-in", "checking", "retry"]))

class GetEnvironment extends Query.Service<GetEnvironment>()("dashboard/GetEnvironment", {
	args: EnvironmentKey,
	success: Environment,
	error: CollectionError,
	staleTime: 0,
	refetchInterval: (result) => {
		const environment = valueOf(result)
		if (environment === undefined || environment.archived_at !== null) {
			return undefined
		}
		return environment.build?.state === "pending"
			? "5 seconds"
			: environment.config.type === "self_hosted"
				? "15 seconds"
				: undefined
	},
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.environments.retrieve(id, signal),
			catch: collectionError,
		}),
	)
}

const Message = UiSchema.TaggedEnum({
	ClickedLink: { href: Schema.String },
	RequestedRebuild: {},
	Refetch: {},
	QueryChanged: {
		version: Schema.NullOr(Schema.Finite),
		building: Schema.Boolean,
		status: ReadStatus,
	},
	Authenticated: {},
	Edit: {},
	Cancel: { confirmed: Schema.Boolean },
	KeepEditing: {},
	ReviewArchive: {},
	CancelArchive: {},
	ConfirmArchive: {},
	Save: {},
	ChangeDraft: { draft: Draft },
	ChooseHosts: { choice: Choice },
	ChooseSetup: { field: SetupKey, choice: Choice },
	Review: {},
	Succeeded: { saved: Schema.optionalKey(Environment) },
	Failed: { error: ArchiveFailure, conflicted: Schema.Boolean, signedOut: Schema.Boolean },
})

const Events = UiSchema.TaggedEnum({
	ChangedEdit: { pending: Schema.Boolean, refresh: Schema.optionalKey(Schema.Boolean) },
})
type Message = typeof Message.Type

class RefreshEnvironment extends Command.Service<RefreshEnvironment>()(
	"dashboard/RefreshEnvironment",
	{
		args: EnvironmentKey,
		invalidates: (args) => [GetEnvironment.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

class RebuildEnvironment extends Command.Service<RebuildEnvironment>()(
	"dashboard/RebuildEnvironment",
	{
		args: EnvironmentKey,
		success: Message,
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async () => {
			try {
				await environmentWrites.rebuild(id)
				return Message.Succeeded({})
			} catch (error) {
				return Message.Failed({
					error: archiveFailureOf(error),
					conflicted: error instanceof ApiError && error.status === 409,
					signedOut: isSignedOut(error),
				})
			}
		}),
	)
}

const buildInputs = ({ packages, env, files, setup }: Environment["config"]) =>
	JSON.stringify([packages, env, files, setup])

class WriteEnvironment extends Command.Service<WriteEnvironment>()("dashboard/WriteEnvironment", {
	args: { base: Environment, draft: Schema.NullOr(Draft) },
	success: Message,
	// Coming back at once shows what was saved, also before it is read again.
	writes: (result) =>
		result._tag === "Succeeded" && result.saved !== undefined
			? [GetEnvironment.set({ id: result.saved.id }, result.saved)]
			: [],
}) {
	static readonly layer = this.toLayer(({ base, draft }) =>
		Effect.promise(async () => {
			try {
				const saved = await (draft === null
					? environmentWrites.archive(base.id, base.version)
					: environmentWrites.update(base.id, changesOf(base, draft)))
				// Only a read reports build status, and a different setup has its own build.
				return Message.Succeeded({
					saved: {
						...(base.runner === undefined ? {} : { runner: base.runner }),
						...(base.build === undefined || buildInputs(base.config) !== buildInputs(saved.config)
							? {}
							: { build: base.build }),
						...saved,
					},
				})
			} catch (error) {
				return Message.Failed({
					error: archiveFailureOf(error),
					conflicted: error instanceof ApiError && error.status === 409,
					signedOut: isSignedOut(error),
				})
			}
		}),
	)
}

const newEdit = (base: Environment): Edit => ({
	base,
	draft: draftOf(base),
	conflicted: false,
	reviewedVersion: base.version,
	hosts: null,
	setup: {},
})

function reviewOf(current: Environment, edit: Edit) {
	const updated = current.version !== edit.base.version
	const base = draftOf(edit.base)
	const saved = draftOf(current)
	const hosts = hostValues(edit.draft.network.hosts)
	const baseHosts = hostValues(base.network.hosts)
	const savedHosts = hostValues(saved.network.hosts)
	const hostConflict =
		updated &&
		edit.draft.network.type === "limited" &&
		saved.network.type === "limited" &&
		!sameHosts(hosts, baseHosts) &&
		!sameHosts(savedHosts, baseHosts) &&
		!sameHosts(hosts, savedHosts)
	const setup = updated ? setupConflictsOf(edit.draft.setup, base.setup, saved.setup) : []
	return { updated, base, saved, hostConflict, setup }
}

function reviewed(current: Environment, edit: Edit, hosts: Edit["hosts"]): Edit {
	const review = reviewOf(current, edit)
	const savedSetup = review.setup
		.filter(({ key }) => edit.setup[key] === "saved")
		.map(({ key }) => key)
	const draft = rebaseDraft(edit.draft, review.base, review.saved, savedSetup)
	return {
		...newEdit(current),
		draft:
			hosts === "saved"
				? { ...draft, network: { ...draft.network, hosts: review.saved.network.hosts } }
				: draft,
	}
}

const canSave = (current: Environment, edit: Edit, limitedNetworking: boolean) => {
	const changes = changesOf(edit.base, edit.draft)
	return (
		current.archived_at === null &&
		current.version === edit.base.version &&
		!edit.conflicted &&
		Object.keys(changes).length > 1 &&
		changes.name !== "" &&
		!(
			limitedNetworking &&
			current.config.type === "cloud" &&
			changes.config?.networking?.type === "unrestricted"
		) &&
		setupNetworkingProblem(edit.draft) === undefined
	)
}

const returnToSignIn = ({ id, from }: typeof EnvironmentLocation.Type) =>
	Navigate.make({
		href: hrefWith(
			"/sign-in",
			signInSearch(
				hrefWith(`/environments/${encodeURIComponent(id)}`, {
					from: catalogOrigin(from, "/environments"),
				}),
			),
		),
		replace: true,
	})

const draftKey = "environment-edit-draft"

export const EnvironmentPage = Html.component({
	name: "EnvironmentDetail",
	props: EnvironmentLocation,
	model: Schema.Struct({
		writing: Schema.Boolean,
		edit: Schema.NullOr(Edit),
		archiveReview: Schema.NullOr(Environment),
		error: Schema.NullOr(ArchiveFailure),
		rebuildRefused: Schema.Boolean,
		recovery: Recovery,
		closing: Schema.Boolean,
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		environment: {
			query: GetEnvironment,
			args: ({ props: { id } }) => ({ id }),
			onChange: (result) => {
				const environment = valueOf(result)
				const version = environment?.version ?? null
				const error = errorOf(result)
				const status = result.waiting
					? "loading"
					: error?.signedOut === true
						? "signed-out"
						: error !== undefined
							? "failed"
							: version === null
								? "loading"
								: "ready"
				return Message.QueryChanged({
					version,
					building: environment?.build?.state === "pending",
					status,
				})
			},
		},
	},
})
	.make({
		head: ({ model, queries }) => {
			if (model.recovery === "sign-in") {
				return [Head.title("Sign in · Checkfu")]
			}
			const environment = valueOf(queries.environment)
			const error = errorOf(queries.environment)
			return environment === undefined || error?.signedOut === true || error?.unavailable === true
				? []
				: [Head.title(`${environment.name} · Checkfu`)]
		},
		init: () => ({
			edit: null,
			archiveReview: null,
			error: null,
			rebuildRefused: false,
			writing: false,
			recovery: null,
			closing: false,
		}),
		subscriptions: ({ model: { edit, writing } }) => [
			edit !== null &&
				(writing || !sameEnvironmentDraft(edit.draft, draftOf(edit.base))) &&
				holdDraft(draftKey, { resource: "environment", saving: writing }),
		],
		update: {
			ClickedLink: ($, { href }) => $.run(Navigate.make({ href })),
			KeepEditing: ($) => $.evolve({ closing: false }),
			RequestedRebuild: ($) => {
				const current = valueOf($.queries.environment)
				return current?.build === undefined ||
					current.build.state === "pending" ||
					current.archived_at !== null ||
					$.model.writing ||
					$.model.edit !== null ||
					$.model.archiveReview !== null
					? $.model
					: $.evolve({ error: null, writing: true }).run(
							RebuildEnvironment.make({ id: current.id }),
						)
			},
			Refetch: ($) =>
				$.evolve({ recovery: $.model.recovery === "retry" ? "checking" : $.model.recovery }).run(
					RefreshEnvironment.make({ id: $.props.id }),
				),
			QueryChanged: ($, { version, building, status }) => {
				const { edit, recovery, rebuildRefused } = $.model
				if (rebuildRefused && edit === null && status === "ready" && !building) {
					return $.evolve({ error: null, rebuildRefused: false })
				}
				if (status === "signed-out") {
					return edit === null ? $.run(returnToSignIn($.props)) : $.evolve({ recovery: "sign-in" })
				}
				const reviewedEdit =
					edit === null || version === null || edit.reviewedVersion === version
						? edit
						: { ...edit, reviewedVersion: version, hosts: null, setup: {} }
				if (recovery === "checking" && status === "ready") {
					return $.evolve({ edit: reviewedEdit, recovery: null }).run(
						HtmlCommand.focus(EditorForm, () => Component.noop),
					)
				}
				if (recovery === "checking" && status === "failed") {
					return $.evolve({ recovery: "retry" })
				}
				return edit === reviewedEdit ? $.model : $.evolve({ edit: reviewedEdit })
			},
			Authenticated: ($) =>
				$.evolve({ recovery: "checking" })
					.emit(Events.ChangedEdit({ pending: true, refresh: true }))
					.run(RefreshEnvironment.make({ id: $.props.id })),
			Edit: ($) => {
				const current = valueOf($.queries.environment)
				return current === undefined ||
					current.archived_at !== null ||
					$.model.archiveReview !== null
					? $.model
					: $.evolve({ edit: newEdit(current), error: null })
							.emit(Events.ChangedEdit({ pending: true }))
							.run(HtmlCommand.focus(EditorForm, () => Component.noop))
			},
			Cancel: ($, { confirmed }) => {
				const { edit, writing } = $.model
				if (edit === null || writing) {
					return $.model
				}
				if (!confirmed && !sameEnvironmentDraft(edit.draft, draftOf(edit.base))) {
					return $.evolve({ closing: true })
				}
				return $.evolve({ edit: null, error: null, closing: false })
					.emit(Events.ChangedEdit({ pending: false }))
					.run(HtmlCommand.focus(EditTrigger, () => Component.noop))
			},
			ChangeDraft: ($, { draft }) =>
				$.model.edit === null ? $.model : $.evolve({ edit: { ...$.model.edit, draft } }),
			ChooseHosts: ($, { choice }) => {
				const current = valueOf($.queries.environment)
				const edit = $.model.edit
				if (current === undefined || edit === null || edit.reviewedVersion !== current.version) {
					return $.model
				}
				return $.evolve({
					edit:
						reviewOf(current, edit).setup.length === 0
							? reviewed(current, edit, choice)
							: { ...edit, hosts: choice },
					error: null,
				})
			},
			ChooseSetup: ($, { field, choice }) => {
				const current = valueOf($.queries.environment)
				const edit = $.model.edit
				return current === undefined || edit === null || edit.reviewedVersion !== current.version
					? $.model
					: $.evolve({ edit: { ...edit, setup: { ...edit.setup, [field]: choice } } })
			},
			Review: ($) => {
				const current = valueOf($.queries.environment)
				const edit = $.model.edit
				if (
					current === undefined ||
					edit === null ||
					edit.reviewedVersion !== current.version ||
					current.version === edit.base.version
				) {
					return $.model
				}
				const state = reviewOf(current, edit)
				return (state.hostConflict && edit.hosts === null) ||
					state.setup.some(({ key }) => edit.setup[key] === undefined)
					? $.model
					: $.evolve({ edit: reviewed(current, edit, edit.hosts), error: null })
			},
			ReviewArchive: ($) => {
				const current = valueOf($.queries.environment)
				const { archiveReview, edit, writing } = $.model
				return current === undefined ||
					current.archived_at !== null ||
					archiveReview !== null ||
					edit !== null ||
					writing
					? $.model
					: $.evolve({ archiveReview: current, error: null })
			},
			CancelArchive: ($) =>
				$.model.writing
					? $.model
					: $.evolve({ archiveReview: null }).run(
							HtmlCommand.focus(ArchiveTrigger, () => Component.noop),
						),
			ConfirmArchive: ($) => {
				const current = valueOf($.queries.environment)
				const { archiveReview, writing } = $.model
				return archiveReview === null ||
					current?.id !== archiveReview.id ||
					current.archived_at !== null ||
					writing
					? $.model
					: $.evolve({ error: null, writing: true }).run(
							WriteEnvironment.make({ base: archiveReview, draft: null }),
						)
			},
			Save: ($) => {
				const current = valueOf($.queries.environment)
				const edit = $.model.edit
				return current === undefined ||
					edit === null ||
					!canSave(current, edit, $.props.limitedNetworking === true) ||
					$.model.recovery !== null ||
					$.model.writing
					? $.model
					: $.evolve({ error: null, writing: true }).run(
							WriteEnvironment.make({ base: edit.base, draft: edit.draft }),
						)
			},
			Succeeded: ($) => {
				const saved = $.evolve({
					edit: null,
					archiveReview: null,
					error: null,
					writing: false,
					recovery: null,
					closing: false,
				}).run(RefreshEnvironment.make({ id: $.props.id }))
				return $.model.edit === null
					? saved
					: saved
							.emit(Events.ChangedEdit({ pending: false }))
							.run(focusWhenLost(EditTrigger), AfterSave.make({ key: draftKey }))
			},
			Failed: ($, { error, conflicted, signedOut }) => {
				const edit = $.model.edit
				if (signedOut) {
					return edit === null
						? $.run(returnToSignIn($.props))
						: $.evolve({ recovery: "sign-in", writing: false, error: null })
				}
				const next = $.evolve({
					error,
					rebuildRefused: conflicted && edit === null && $.model.archiveReview === null,
					writing: false,
					archiveReview: null,
					edit: edit === null ? null : { ...edit, conflicted },
				})
				if ($.model.archiveReview === null) {
					// Only a rebuild fails outside of a form: another one may be running.
					return edit === null ? next.run(RefreshEnvironment.make({ id: $.props.id })) : next
				}
				return next.run(
					...(error.automationId === null ? [focusWhenLost(ArchiveTrigger)] : []),
					...(conflicted ? [RefreshEnvironment.make({ id: $.props.id })] : []),
				)
			},
		},
		view: (h, model) => {
			const current = valueOf(h.queries.environment)
			const error = errorOf(h.queries.environment)
			const { archiveReview, edit, recovery, closing } = model
			const frame = h.div.attrs(sx(styles.root))
			const draftReview = !closing
				? null
				: draftDiscardDialog(h, {
						resource: "environment",
						closing,
						pending: model.writing,
						keepEditing: Message.KeepEditing(),
						confirm: Message.Cancel({ confirmed: true }),
					})
			if (recovery === "sign-in") {
				return frame.children(
					draftReview,
					SignIn(h, {
						props: {
							embedded: true,
							idPrefix: "environment-sign-in",
							description: "Your Environment draft is still here. Sign in to continue.",
						},
						onEmit: () => Message.Authenticated(),
						fallback: (result) => loadingPart(h, result, "sign-in"),
					}),
				)
			}
			if (recovery === "checking") {
				return frame.children(
					draftReview,
					h.p.attr("role", "status").children("Checking the latest Environment…"),
				)
			}
			if (recovery === "retry") {
				return frame.children(
					draftReview,
					Callout(h, "error", [
						"Could not check the latest Environment. Your draft is still here. ",
						Button(h, { size: "sm", variant: "outline" })
							.on("click", Message.Refetch())
							.children("Try again"),
					]),
				)
			}
			const blocked = model.writing
			const archiveOpen = archiveReview !== null && current?.archived_at === null
			if (current === undefined || error?.unavailable === true) {
				return frame.children(
					draftReview,
					error === undefined
						? h.p.attr("role", "status").children("Loading environment…")
						: loadFailure<Message>(h, {
								resource: "Environment",
								error,
								list: {
									href: "/environments",
									label: "Environments",
									open: Message.ClickedLink({ href: "/environments" }),
								},
								retry: Message.Refetch(),
							}),
				)
			}
			const from = catalogOrigin(h.props.from, "/environments")
			const back = from === undefined ? "/environments" : withAnchor(from, current.id)
			const start = hrefWith("/sessions/new", { environment: current.id })
			const automation = hrefWith("/automations/new", { environment: current.id })
			return frame.children(
				draftReview,
				PageHeader(h, {
					title: current.name,
					id: current.id,
					...(current.description === null ? {} : { description: current.description }),
					breadcrumb: [
						routeLink<Message>(h, back, Message.ClickedLink({ href: back })).children(
							"Environments",
						),
					],
					accessory: [
						current.archived_at === null ? Chip(h, "Active", "green") : Chip(h, "Archived", "gray"),
					],
					...(current.archived_at !== null || edit !== null
						? {}
						: {
								actions: [
									blocked || archiveOpen
										? null
										: actionLink(
												h,
												start,
												Message.ClickedLink({ href: start }),
												"default",
											).children("Start session"),
									blocked || archiveOpen
										? null
										: actionLink(
												h,
												automation,
												Message.ClickedLink({ href: automation }),
												"outline",
											).children("Use in new automation"),
									Button(h, { size: "sm", variant: "outline" })
										.ref(EditTrigger)
										.disabled(blocked || archiveOpen)
										.on("click", Message.Edit())
										.children("Edit"),
									Button(h, { size: "sm", variant: "ghost" })
										.ref(ArchiveTrigger)
										.attrs({
											"aria-expanded": archiveOpen ? "true" : "false",
											"aria-controls": archiveOpen ? archiveConfirmationId : undefined,
										})
										.disabled(blocked || archiveOpen)
										.on("click", Message.ReviewArchive())
										.children("Archive"),
								],
							}),
				}),
				(current.warnings ?? []).length === 0
					? null
					: Callout(
							h,
							"info",
							(current.warnings ?? []).map(({ type, message }) => h.p.key(type).children(message)),
						),
				archiveOpen
					? ConfirmAction(h, {
							id: archiveConfirmationId,
							label: model.writing ? "Archiving…" : "Archive environment",
							description: `Archive ${archiveReview.name} (v${archiveReview.version})? New Sessions will need a different Environment. Move or archive any Automations that still use this one first.`,
							pending: model.writing,
							confirm: Message.ConfirmArchive(),
							cancel: Message.CancelArchive(),
						})
					: null,
				edit === null
					? [
							model.error === null
								? null
								: archiveFailureNotice(h, model.error, "Environment", (href) =>
										Message.ClickedLink({ href }),
									),
							DescriptionList(h, [
								...Description(h, "Machines", [
									current.config.type === "self_hosted" ? "Self-hosted runner" : "Managed",
								]),
								...runnerFacts(h, current),
								...networkFacts(h, current),
								...setupFacts(h, current),
								...buildFacts(h, current, blocked || archiveOpen, h.isRunning(RebuildEnvironment)),
								...Description(h, "Version", [`v${current.version}`]),
								...Description(h, "Created", [timeAgo(current.created_at)]),
							]),
							current.config.type === "self_hosted" && current.archived_at === null
								? RunnerSetup(h, {
										props: { id: current.id, hasKey: current.runner_key !== null },
										fallback: (result) => loadingPart(h, result, "runner setup"),
									})
								: null,
						]
					: editor(
							h,
							current,
							edit,
							blocked,
							model.error?.message ?? null,
							h.props.limitedNetworking === true,
						),
			)
		},
	})
	.pipe(
		Component.provide([
			GetEnvironment.layer,
			RefreshEnvironment.layer,
			RebuildEnvironment.layer,
			WriteEnvironment.layer,
			AfterSave.layer,
		]),
	)

function runnerFacts(h: Html.H<Message>, { config, runner }: Environment) {
	if (config.type !== "self_hosted") {
		return []
	}
	return Description(h, "Runner", [
		h.div
			.attrs(sx(styles.actions))
			.children(
				h.span
					.attr("role", "status")
					.children(
						runner === undefined
							? Chip(h, "Could not check", "gray")
							: runner === null
								? Chip(h, "Not connected", "gray")
								: Chip(h, "Connected", "green"),
					),
				runner === undefined || runner === null
					? null
					: h.span.attrs(sx(ui.hint)).children(`last call ${timeAgo(runner.seen_at)}`),
			),
	])
}

function networkFacts(h: Html.H<Message>, current: Environment) {
	if (current.config.type === "self_hosted") {
		return Description(h, "Network", ["Controlled by the runner host"])
	}
	const network = current.config.networking
	return [
		...Description(h, "Network", [network.type]),
		...(network.type === "limited"
			? [
					...Description(h, "Allowed hosts", [network.allowed_hosts.join(", ") || "None"]),
					...Description(h, "MCP servers", [network.allow_mcp_servers ? "Allowed" : "Blocked"]),
					...Description(h, "Package managers", [
						network.allow_package_managers ? "Allowed" : "Blocked",
					]),
				]
			: []),
	]
}

function buildFacts(h: Html.H<Message>, current: Environment, blocked: boolean, running: boolean) {
	const build = current.build
	if (build === undefined) {
		return []
	}
	const state = () => {
		switch (build.state) {
			case "never_built":
				return Chip(h, "Never built", "gray")
			case "pending":
				return Chip(h, "Building", "gray", true)
			case "ready":
				return Chip(h, "Ready", "green")
			case "failed":
				return Chip(h, `Failed at ${build.error_code}`, "red")
		}
	}
	return Description(h, "Setup build", [
		h.div
			.attrs(sx(styles.actions))
			.children(
				h.span
					.attr("role", "status")
					.children(running ? Chip(h, "Building", "gray", true) : state()),
				running || build.state === "never_built"
					? null
					: h.span
							.attrs(sx(ui.hint))
							.children(timeAgo(build.state === "pending" ? build.started_at : build.finished_at)),
				current.archived_at !== null || running || build.state === "pending"
					? null
					: Button(h, { variant: "outline", size: "sm" })
							.disabled(blocked)
							.on("click", Message.RequestedRebuild())
							.children("Rebuild"),
			),
		build.state === "failed" && !running
			? h.pre.attrs(sx(styles.preformatted)).children(build.log_tail)
			: null,
	])
}

function setupFacts(h: Html.H<Message>, current: Environment) {
	const setup = current.config.setup
	const packages = MANAGERS.flatMap(({ key }) =>
		(current.config.packages?.[key] ?? []).map((name) => `${key} ${name}`),
	)
	const variables = Object.keys(current.config.env ?? {})
	const files = (current.config.files ?? []).map(({ path }) => path)
	return [
		...Description(h, "Packages", [packages.join(", ") || "None"]),
		...Description(h, "Variables", [variables.join(", ") || "None"]),
		...Description(h, "Files", [files.join(", ") || "None"]),
		...(setup?.steps === undefined
			? Description(h, "Setup script", [
					setup?.script === undefined
						? "None"
						: h.pre.attrs(sx(styles.preformatted)).children(setup.script),
				])
			: Description(h, "Setup steps", [
					h.ol.children(
						setup.steps.map(({ command, cwd }) =>
							h.li.children(
								h.pre.attrs(sx(styles.preformatted)).children(command),
								cwd === undefined ? null : h.span.attrs(sx(ui.hint)).children(`in ${cwd}`),
							),
						),
					),
				])),
	]
}

function editor(
	h: Html.H<Message> & { readonly isRunning: (command: typeof RefreshEnvironment) => boolean },
	current: Environment,
	edit: Edit,
	blocked: boolean,
	error: string | null,
	limitedNetworking: boolean,
) {
	const review = reviewOf(current, edit)
	const archived = current.archived_at !== null
	const reviewing = !archived && (review.updated || edit.conflicted)
	return h.form
		.ref(EditorForm)
		.attrs({ "aria-label": "Environment editor", tabindex: "-1", ...sx(styles.form) })
		.on("submit", Message.Save())
		.children(
			archived
				? Callout(h, "info", ["This environment was archived while you were editing."])
				: null,
			reviewing
				? reviewView(h, current, edit, blocked, review, h.isRunning(RefreshEnvironment))
				: null,
			h.fieldset
				.attrs(sx(styles.fields))
				.disabled(archived || blocked || review.setup.length > 0)
				.children(
					fields(
						h,
						edit.draft,
						current.config.type === "self_hosted",
						limitedNetworking,
						current.config.setup?.steps?.length ?? 0,
					),
				),
			current.config.type === "self_hosted"
				? null
				: h.p
						.attrs(sx(ui.controlHint))
						.children("Sessions pick up network changes when their next turn starts."),
			error === null || reviewing ? null : Callout(h, "error", [error]),
			h.div.attrs(sx(styles.actions)).children(
				Button(h, { type: "submit" })
					.disabled(blocked || !canSave(current, edit, limitedNetworking))
					.children("Save changes"),
				Button(h, { variant: "outline" })
					.disabled(blocked)
					.on("click", Message.Cancel({ confirmed: false }))
					.children("Cancel"),
			),
		)
}

function reviewView(
	h: Html.H<Message>,
	current: Environment,
	edit: Edit,
	blocked: boolean,
	review: ReturnType<typeof reviewOf>,
	refreshing: boolean,
) {
	const choose = (choice: "saved" | "draft") =>
		Button(h, { size: "sm", variant: edit.hosts === choice ? "default" : "outline" })
			.attr(
				"aria-pressed",
				review.setup.length === 0 ? undefined : edit.hosts === choice ? "true" : "false",
			)
			.disabled(blocked)
			.on("click", Message.ChooseHosts({ choice }))
			.children(`Keep ${choice} allowlist`)
	return Callout(h, "info", [
		h.p.children("Your draft is still here. Review the current environment before saving."),
		review.updated
			? h.div.attrs(sx(styles.review)).children(
					DescriptionList(h, [
						...Description(h, "Name", [current.name]),
						...Description(h, "Description", [current.description || "None"]),
						...networkFacts(h, current),
						...(review.setup.length === 0 &&
						(current.config.setup !== undefined || current.config.packages !== undefined)
							? setupFacts(h, current)
							: []),
					]),
					review.hostConflict
						? [
								h.p.children(
									"The saved and draft allowlists both changed. Choose the list to keep.",
								),
								h.div.attrs(sx(styles.actions)).children(choose("saved"), choose("draft")),
							]
						: null,
					review.setup.map(({ key, label, saved, draft }) =>
						h.section
							.key(key)
							.attrs({ "aria-label": label, ...sx(styles.choiceSection) })
							.children(
								h.h3.attrs(sx(ui.medium)).children(label),
								h.div.attrs(sx(styles.columns)).children(
									(
										[
											["saved", saved],
											["draft", draft],
										] as const
									).map(([choice, value]) =>
										h.div
											.key(choice)
											.attrs(sx(styles.choice))
											.children(
												h.pre.attrs(sx(styles.preview)).children(value || "None"),
												Button(h, {
													size: "sm",
													variant: edit.setup[key] === choice ? "default" : "outline",
												})
													.attr("aria-pressed", edit.setup[key] === choice ? "true" : "false")
													.disabled(blocked)
													.on("click", Message.ChooseSetup({ field: key, choice }))
													.children(`Keep ${choice} ${label.toLowerCase()}`),
											),
									),
								),
							),
					),
					!review.hostConflict || review.setup.length > 0
						? Button(h, { size: "sm", variant: "outline" })
								.disabled(
									blocked ||
										(review.hostConflict && edit.hosts === null) ||
										review.setup.some(({ key }) => edit.setup[key] === undefined),
								)
								.on("click", Message.Review())
								.children(`Use v${current.version} as the base`)
						: null,
				)
			: Button(h, { size: "sm", variant: "outline" })
					.disabled(blocked || refreshing)
					.on("click", Message.Refetch())
					.children("Check latest version"),
	])
}

function fields(
	h: Html.H<Message>,
	draft: EnvironmentDraft,
	selfHosted: boolean,
	limitedNetworking: boolean,
	savedSteps: number,
) {
	const { network, setup } = draft
	const change = (patch: Partial<EnvironmentDraft>) =>
		Message.ChangeDraft({ draft: { ...draft, ...patch } })
	const hosts = (hosts: typeof network.hosts) => change({ network: { ...network, hosts } })
	const setupProblem = setupNetworkingProblem(draft)
	return [
		Field(h, { id: "environment-edit-name", label: "Name" }, (attrs) => [
			Input(h)
				.attrs({ ...attrs, required: "" })
				.value(draft.name)
				.on("input", ({ value }) => change({ name: value })),
		]),
		Field(h, { id: "environment-edit-description", label: "Description" }, (attrs) => [
			Input(h)
				.attrs(attrs)
				.value(draft.description)
				.on("input", ({ value }) => change({ description: value })),
		]),
		selfHosted
			? null
			: h.div.attrs(sx(styles.stack)).children(
					NetworkAccess(h, "environment-edit-network", network.type, limitedNetworking, (type) =>
						change({ network: { ...network, type } }),
					),
					network.type === "limited"
						? [
								EnvironmentHostFields(h, {
									id: "environment-edit-hosts",
									hosts: network.hosts,
									change: hosts,
								}),
								h.label.attrs(sx(styles.check, ui.body)).children(
									h.input
										.attr("type", "checkbox")
										.checked(network.mcp)
										.on("change", ({ checked }) =>
											change({ network: { ...network, mcp: checked } }),
										),
									"Allow MCP servers",
								),
								h.label.attrs(sx(styles.check, ui.body)).children(
									h.input
										.attr("type", "checkbox")
										.checked(network.packageManagers)
										.on("change", ({ checked }) =>
											change({ network: { ...network, packageManagers: checked } }),
										),
									"Allow package managers",
								),
							]
						: null,
				),
		...EnvironmentSetupFields(h, {
			idPrefix: "environment-edit",
			setup,
			steps: savedSteps,
			problem: setupProblem,
			change: (key, value) => change({ setup: { ...setup, [key]: value } }),
		}),
	]
}
