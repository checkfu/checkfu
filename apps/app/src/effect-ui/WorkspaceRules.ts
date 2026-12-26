import { Command, Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { CollectionError, collectionError } from "./Collection.ts"
import type { Credential } from "./WorkspaceCredentials.ts"
import type { GetMountChecks, MountStatus, Workspace } from "./WorkspaceData.ts"
import { errorOf, valueOf } from "./query-result.ts"
import type { Component } from "effect/ui"
import type * as Rules from "../pages/workspace-rules.ts"

const isRules = (value: unknown): value is typeof Rules =>
	typeof value === "object" && value !== null && "mountStatus" in value

/** The rules for resources and credentials, which only a workspace that holds some needs. */
export class LoadWorkspaceRules extends Query.Service<LoadWorkspaceRules>()(
	"dashboard/WorkspaceRules",
	{
		success: Schema.declare(isRules),
		error: CollectionError,
		staleTime: "Infinity",
		idleTimeToLive: "Infinity",
	},
) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: () => import("../pages/workspace-rules.ts"),
			catch: collectionError,
		}),
	)
}

export class RetryWorkspaceRules extends Command.Service<RetryWorkspaceRules>()(
	"dashboard/RetryWorkspaceRules",
	{ invalidates: () => [LoadWorkspaceRules.entry({})] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const needsRules = ({ resources, vaultIds, explicit, machine }: Workspace) =>
	[resources, vaultIds, Object.keys(explicit), Object.keys(machine)].some(
		({ length }) => length > 0,
	)

/** Checks a workspace. One that needs the rules is not valid before they have loaded. */
export const checkWorkspace = (
	workspace: Workspace,
	credentials: ReadonlyArray<Credential>,
	queries: {
		readonly rules: Component.QueryResultOf<Component.QueryOne<typeof LoadWorkspaceRules>>
		readonly mounts: Component.QueryResultOf<Component.QueryOne<typeof GetMountChecks>>
	},
) => {
	const rules = needsRules(workspace) ? valueOf(queries.rules) : undefined
	const valid = rules !== undefined || !needsRules(workspace)
	const failed = !valid && errorOf(queries.rules) !== undefined
	const loading = !valid && !failed
	return {
		rules,
		loading,
		failed,
		waiting: queries.mounts.waiting || loading,
		mounts: rules?.mountStatus(
			workspace.resources,
			valueOf(queries.mounts) ?? [],
			queries.mounts.waiting,
		) ?? { checks: new Map<string, MountStatus>(), errors: new Map<string, string>(), valid },
		machine: rules?.workspaceMachine(workspace, credentials) ?? {
			gone: [],
			invalid: !valid,
			bindings: [],
		},
	}
}
