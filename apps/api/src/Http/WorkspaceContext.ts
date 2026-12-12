import {
	DEFAULT_WORKSPACE_ID,
	SINGLE_PATH_SEGMENT_MESSAGE,
	WORKSPACE_HEADER,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { WorkspaceScope } from "./Api.ts"
import { AuthenticatedApiKeyWorkspace } from "./ApiKeyAuth.ts"
import { reject, requestPath } from "./HttpHelpers.ts"

export interface WorkspaceContextService {
	readonly workspaceId: WorkspaceId
}

/**
 * Optional host-injected workspace override supplied by an embedding Worker or router.
 * When provided, takes precedence over the `X-Checkfu-Workspace` request header.
 */
export class WorkspaceContext extends Context.Service<WorkspaceContext, WorkspaceContextService>()(
	"@checkfu/api/WorkspaceContext",
) {}

/**
 * Active workspace ID for the current request. Defaults to `ws_default` when unset so
 * single-workspace callers and internal unit tests require zero extra setup.
 */
export const CurrentWorkspace = Context.Reference<WorkspaceId>("@checkfu/api/CurrentWorkspace", {
	defaultValue: () => DEFAULT_WORKSPACE_ID,
})

const isWorkspaceId = Schema.is(WorkspaceId)

const isMutatingMethod = (method: string): boolean =>
	method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE"

const isWorkspaceLifecyclePath = (path: string, workspaceId: WorkspaceId): boolean =>
	path === `/v1/workspaces/${workspaceId}/restore` || path === `/v1/workspaces/${workspaceId}`

const WORKSPACES_PREFIX = "/v1/workspaces/"

const workspacePathTarget = (path: string): string | null => {
	if (!path.startsWith(WORKSPACES_PREFIX)) {
		return null
	}
	const rest = path.slice(WORKSPACES_PREFIX.length)
	const slash = rest.indexOf("/")
	const raw = slash === -1 ? rest : rest.slice(0, slash)
	if (raw.length === 0) {
		return null
	}
	try {
		return decodeURIComponent(raw)
	} catch {
		return raw
	}
}

export const WorkspaceScopeLive = Layer.effect(
	WorkspaceScope,
	Effect.gen(function* () {
		const tenants = yield* Effect.serviceOption(TenantClient)
		return (httpEffect) =>
			Effect.gen(function* () {
				const injected = yield* Effect.serviceOption(WorkspaceContext)
				if (Option.isSome(injected)) {
					return yield* Effect.provideService(
						httpEffect,
						CurrentWorkspace,
						injected.value.workspaceId,
					)
				}
				if (Option.isNone(tenants)) {
					return yield* reject(404, "Workspace not found.")
				}
				const directory = tenants.value.directory
				const request = yield* HttpServerRequest.HttpServerRequest
				const raw = request.headers[WORKSPACE_HEADER]
				const trimmed = raw?.trim() ?? ""
				const keyWorkspace = yield* AuthenticatedApiKeyWorkspace
				if (keyWorkspace !== null) {
					if (trimmed.length > 0 && trimmed !== keyWorkspace) {
						return yield* reject(
							403,
							`This API key is scoped to workspace ${keyWorkspace} and cannot access ${trimmed}.`,
						)
					}
					const path = requestPath(request)
					if (
						(path === "/v1/workspaces" || path === "/v1/workspaces/") &&
						request.method === "POST"
					) {
						return yield* reject(
							403,
							`This API key is scoped to workspace ${keyWorkspace} and cannot create workspaces.`,
						)
					}
					const pathTarget = workspacePathTarget(path)
					if (pathTarget !== null && pathTarget !== keyWorkspace) {
						return yield* reject(
							403,
							`This API key is scoped to workspace ${keyWorkspace} and cannot access ${pathTarget}.`,
						)
					}
					if (keyWorkspace === DEFAULT_WORKSPACE_ID) {
						return yield* Effect.provideService(httpEffect, CurrentWorkspace, keyWorkspace)
					}
					const state = yield* directory.getWorkspace(keyWorkspace)
					if (state === null || state.status === "erased") {
						return yield* reject(404, `Workspace ${keyWorkspace} not found.`)
					}
					if (state.status === "erasing") {
						return yield* reject(409, `Workspace ${keyWorkspace} is being erased.`)
					}
					if (
						state.status === "archived" &&
						isMutatingMethod(request.method) &&
						!isWorkspaceLifecyclePath(path, keyWorkspace)
					) {
						return yield* reject(
							409,
							`Workspace ${keyWorkspace} is archived and cannot be mutated until restored.`,
						)
					}
					return yield* Effect.provideService(httpEffect, CurrentWorkspace, keyWorkspace)
				}
				if (trimmed.length === 0) {
					return yield* Effect.provideService(httpEffect, CurrentWorkspace, DEFAULT_WORKSPACE_ID)
				}
				if (!isWorkspaceId(trimmed)) {
					return yield* reject(
						400,
						`Invalid ${WORKSPACE_HEADER} header. ${SINGLE_PATH_SEGMENT_MESSAGE}`,
					)
				}
				const workspaceId = WorkspaceId.make(trimmed)
				if (workspaceId === DEFAULT_WORKSPACE_ID) {
					return yield* Effect.provideService(httpEffect, CurrentWorkspace, workspaceId)
				}
				const state = yield* directory.getWorkspace(workspaceId)
				if (state === null || state.status === "erased") {
					return yield* reject(404, `Workspace ${workspaceId} not found.`)
				}
				if (state.status === "erasing") {
					return yield* reject(409, `Workspace ${workspaceId} is being erased.`)
				}
				const path = requestPath(request)
				if (
					state.status === "archived" &&
					isMutatingMethod(request.method) &&
					!isWorkspaceLifecyclePath(path, workspaceId)
				) {
					return yield* reject(
						409,
						`Workspace ${workspaceId} is archived and cannot be mutated until restored.`,
					)
				}
				return yield* Effect.provideService(httpEffect, CurrentWorkspace, workspaceId)
			})
	}),
)
