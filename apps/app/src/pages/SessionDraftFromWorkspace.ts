import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { hrefWith } from "../effect-ui/Navigation.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { NewSessionSearch } from "../effect-ui/routes.ts"
import { Workspace } from "../effect-ui/WorkspaceData.ts"
import { DraftAccess, ListState, renderSessionDraft, SessionDraftAction } from "./NewSession.ts"
import { SessionWorkspaceNotice } from "./SessionWorkspaceSetup.ts"

const ReusedWorkspace = Schema.Struct({
	sessionId: Schema.String,
	title: Schema.String,
	agent: Schema.Struct({ id: Schema.String, version: Schema.Finite }),
	environment: Schema.String,
	spendLimit: Schema.String,
	workspace: Workspace,
	repositoryAccess: Schema.Boolean,
	credentialReview: Schema.Boolean,
	customizedTools: Schema.Boolean,
	switchedRuntime: Schema.Boolean,
	customizedAgent: Schema.Boolean,
})

class ReadSessionWorkspace extends Query.Service<ReadSessionWorkspace>()(
	"dashboard/ReadSessionWorkspace",
	{
		args: { id: Schema.String },
		success: ReusedWorkspace,
		error: CollectionError,
		staleTime: 0,
		idleTimeToLive: 0,
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({
			try: async (signal) =>
				(await import("../session-workspace-copy.ts")).loadSessionWorkspace(id, signal),
			catch: collectionError,
		}),
	)
}

class RetrySessionWorkspace extends Command.Service<RetrySessionWorkspace>()(
	"dashboard/RetrySessionWorkspace",
	{
		args: { id: Schema.String },
		invalidates: (args) => [ReadSessionWorkspace.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Message = UiSchema.TaggedEnum({
	Action: { action: SessionDraftAction },
	RetrySource: { id: Schema.String },
})

export const SessionDraftFromWorkspace = Html.component({
	name: "SessionDraftFromWorkspace",
	props: Schema.Struct({
		source: Schema.String,
		search: NewSessionSearch,
		access: DraftAccess,
		agents: ListState,
		environments: ListState,
	}),
	model: Schema.Null,
	message: Message,
	events: SessionDraftAction,
	restore: false,
	queries: {
		source: {
			query: ReadSessionWorkspace,
			args: ({ props }) => ({ id: props.source }),
			dropPrevious: true,
			restore: false,
		},
	},
})
	.make({
		init: () => null,
		update: {
			Action: ($, { action }) => $.emit(action),
			RetrySource: ($, { id }) => $.run(RetrySessionWorkspace.make({ id })),
		},
		view: (h) => {
			const { source, search, access, agents, environments } = h.props
			const error = errorOf(h.queries.source)
			const reused = error === undefined ? valueOf(h.queries.source) : undefined
			const action = (value: typeof SessionDraftAction.Type) => Message.Action({ action: value })
			return h.div.children(
				SessionWorkspaceNotice(h, {
					props: {
						source,
						workspace: reused ?? null,
						draftHref: hrefWith("/sessions/new", search),
						error: error ?? null,
					},
					onEmit: {
						Open: (value) => action(SessionDraftAction.Open(value)),
						RetrySource: Message.RetrySource,
					},
				}),
				reused === undefined
					? null
					: renderSessionDraft(
							h,
							{
								from_session: reused.sessionId,
								agent: reused.agent.id,
								agent_version: String(reused.agent.version),
								environment: reused.environment,
							},
							{ access, agents, environments },
							action,
							{ spendLimit: reused.spendLimit, workspace: reused.workspace },
						),
			)
		},
	})
	.pipe(Component.provide([ReadSessionWorkspace.layer, RetrySessionWorkspace.layer]))
