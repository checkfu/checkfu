import { agentsExperiment } from "@checkfu/sdk/fetch"
import { ButtonLink } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { apiRequest, checkfu, errorMessage } from "../api.ts"
import { GetAgent, RefreshAgent } from "../effect-ui/AgentReads.ts"
import {
	agentItem,
	GetWorkspaceEnvironment,
	ListWorkspaceItems,
	ReloadWorkspaceItems,
} from "../effect-ui/WorkspaceData.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { workspaceChoice } from "./WorkspaceSelections.ts"

const FindWorkspace = Component.lazy("WorkspaceNameFinder", () =>
	import("./WorkspaceNameFinder.ts").then(({ WorkspaceNameFinder }) => WorkspaceNameFinder),
)
const styles = stylex.create({
	stack: { display: "grid", gap: space.sm, justifyItems: "stretch", minWidth: 0 },
})

const Message = UiSchema.TaggedEnum({
	Choose: { id: Schema.String },
	More: {},
	Retry: {},
	RetrySelected: {},
})
const Events = UiSchema.TaggedEnum({
	Agent: { id: Schema.String },
	Environment: { id: Schema.String },
})

/** An Agent chosen for a step whose version is not known yet, or could not be read. */
export const AgentLookup = Schema.Struct({
	id: Schema.String,
	/** The same Agent can be chosen again while an earlier look for it runs. */
	attempt: Schema.Int,
	error: Schema.NullOr(Schema.String),
})

/** A step names one exact version: the newest, or the baseline while an experiment runs. */
export class FindAgentVersion extends Command.Service<FindAgentVersion>()(
	"dashboard/FindStepAgentVersion",
	{
		args: { id: Schema.String },
		success: UiSchema.TaggedEnum({
			Found: { version: Schema.Finite },
			NotFound: { error: Schema.String },
		}),
	},
) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.promise(async (signal) => {
			try {
				const { version } = await checkfu.agents.retrieve(id, { signal })
				const experiment =
					version === 1
						? undefined
						: await apiRequest(agentsExperiment, { path: { agent_id: id }, signal }).catch(
								() => undefined,
							)
				return {
					_tag: "Found" as const,
					version: experiment?.state === "running" ? experiment.baseline.version : version,
				}
			} catch (error) {
				return { _tag: "NotFound" as const, error: errorMessage(error) }
			}
		}),
	)
}

/** Chooses the Agent or the environment of one Agent step. */
export const WorkflowStepSetup = Html.component({
	name: "WorkflowStepSetup",
	props: Schema.Struct({
		kind: Schema.Literals(["agent", "environment"]),
		selected: Schema.String,
		version: Schema.optionalKey(Schema.Finite),
		lookup: Schema.NullOr(AgentLookup),
		busy: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Message,
	events: Events,
	restore: false,
	queries: {
		list: {
			query: ListWorkspaceItems,
			args: ({ props }) => ({ kind: `${props.kind}s` as const }),
		},
		agent: {
			query: GetAgent,
			args: ({ props: { kind, selected, version } }) =>
				kind === "agent" && version !== undefined ? { id: selected, version } : undefined,
		},
		environment: {
			query: GetWorkspaceEnvironment,
			args: ({ props: { kind, selected } }) =>
				kind === "environment" && selected !== "" ? { id: selected } : undefined,
		},
	},
})
	.make({
		init: () => null,
		update: {
			Choose: ($, { id }) =>
				$.emit($.props.kind === "environment" ? Events.Environment({ id }) : Events.Agent({ id })),
			More: ($) => $.loadMore("list"),
			Retry: ($) => $.run(ReloadWorkspaceItems.make({ kind: `${$.props.kind}s` })),
			RetrySelected: ($) => {
				const { kind, selected, version, lookup } = $.props
				return lookup !== null
					? $.emit(Events.Agent({ id: lookup.id }))
					: kind === "environment"
						? $.run(ReloadWorkspaceItems.make({ kind: "environments", environmentId: selected }))
						: version === undefined
							? $.model
							: $.run(RefreshAgent.make({ id: selected, version }))
			},
		},
		view: (h) => {
			const { kind, version, lookup, busy } = h.props
			const { list, agent, environment } = h.queries
			const page = valueOf(list)
			const selected = lookup?.id ?? h.props.selected
			const named = valueOf(agent)
			const saved = kind === "agent" ? named && agentItem(named) : valueOf(environment)
			const read = kind === "agent" ? agent : environment
			const readError = kind === "agent" ? errorOf(agent) : errorOf(environment)
			const items = (page?.items ?? []).filter(({ archived }) => !archived)
			const at = items.findIndex(({ id }) => id === saved?.id)
			if (saved !== undefined) {
				items.splice(
					at === -1 ? items.length : at,
					at === -1 ? 0 : 1,
					saved.archived ? { ...saved, name: `${saved.name} (archived)` } : saved,
				)
			}
			const more = page?.more
			return h.fieldset.attrs({ disabled: busy ? "" : undefined, ...sx(styles.stack) }).children(
				workspaceChoice(
					h,
					FindWorkspace,
					kind,
					items,
					selected,
					{
						more: more !== undefined && more._tag !== "End",
						waiting: list.waiting || more?._tag === "Loading",
						error:
							errorOf(list)?.message ?? (more?._tag === "Failed" ? more.error.message : undefined),
					},
					{
						select: (id) => Message.Choose({ id }),
						more: Message.More(),
						retry: more?._tag === "Failed" ? Message.More() : Message.Retry(),
					},
					{
						checking: lookup === null ? read.waiting : lookup.error === null,
						error:
							lookup?.error ?? (readError?.unavailable === false ? readError.message : undefined),
						retry: Message.RetrySelected(),
						...(lookup === null && version !== undefined ? { pinnedVersion: version } : {}),
					},
				),
				more?._tag === "End" && items.every(({ archived }) => archived)
					? ButtonLink(h, `/${kind}s/new`, { size: "sm", variant: "outline" })
							.attrs({ target: "_blank", rel: "noopener" })
							.children(`New ${kind} (new tab)`)
					: null,
			)
		},
	})
	.pipe(
		Component.provide([
			ListWorkspaceItems.layer,
			ReloadWorkspaceItems.layer,
			GetWorkspaceEnvironment.layer,
			GetAgent.layer,
			RefreshAgent.layer,
		]),
	)
