import { DEFAULT_WORKSPACE_REQUESTS_PER_MINUTE } from "@checkfu/sdk/Limits"
import { DEFAULT_WORKSPACE_ID, WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as HttpApiGroup from "effect/http-api/HttpApiGroup"
import * as HttpRouter from "effect/http/HttpRouter"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import { CheckfuApi, WorkspaceScope } from "../src/Http/Api.ts"
import { AuthenticatedApiKeyWorkspace } from "../src/Http/ApiKeyAuth.ts"
import { CurrentWorkspace, WorkspaceScopeLive } from "../src/Http/WorkspaceContext.ts"
import { WorkspaceRateLimiter } from "../src/Http/WorkspaceRateLimit.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"

const REQUEST_ID = "req_workspace_scope"
const ID = WorkspaceId.make("ws_scoped")
const OTHER = "ws_other"

type Way = "header" | "pinned key"
type State = "active" | "archived" | "erasing" | "erased" | "missing"

const reach = (directory: TenantClient["Service"]["directory"], state: State) =>
	Effect.gen(function* () {
		if (state === "missing") {
			return
		}
		yield* directory.createWorkspace({
			id: ID,
			name: "Scoped",
			description: "",
			metadata_json: "{}",
		})
		if (state === "archived") {
			yield* directory.archiveWorkspace(ID)
		}
		if (state === "erasing" || state === "erased") {
			yield* directory.beginWorkspaceErasure(ID, false)
		}
		if (state === "erased") {
			yield* directory.completeWorkspaceErasure(ID)
		}
	})

/** What the middleware answers: the workspace the request goes on with, or its refusal. */
const answer = (
	state: State,
	request: {
		readonly method?: string
		readonly path?: string
		readonly pinned?: WorkspaceId
		readonly header?: string
	},
) => {
	const tenants = makeTenantClientMemory()
	const counted: Array<readonly [string, number]> = []
	return Effect.gen(function* () {
		yield* reach(tenants.service.directory, state)
		const scope = yield* WorkspaceScope
		const { agents } = CheckfuApi.groups
		const result = yield* scope(
			Effect.map(CurrentWorkspace, (workspace) => HttpServerResponse.text(workspace)),
			{ group: agents as unknown as HttpApiGroup.Top, endpoint: agents.endpoints.list },
		).pipe(
			Effect.map((response) => ({ workspace: HttpServerResponse.toWeb(response) })),
			Effect.catch((error) => Effect.succeed({ refusal: error })),
		)
		const answered =
			"workspace" in result ? yield* Effect.promise(() => result.workspace.text()) : result.refusal
		return { answered, counted }
	}).pipe(
		Effect.provide(
			WorkspaceScopeLive.pipe(Layer.provide(Layer.succeed(TenantClient, tenants.service))),
		),
		Effect.provideService(AuthenticatedApiKeyWorkspace, request.pinned ?? null),
		Effect.provideService(WorkspaceRateLimiter, {
			admit: (workspace, limit) =>
				Effect.sync(() => {
					counted.push([workspace, limit])
					return true
				}),
		}),
		Effect.provideService(
			HttpServerRequest.HttpServerRequest,
			HttpServerRequest.fromWeb(
				new Request(`http://localhost${request.path ?? "/v1/agents"}`, {
					method: request.method ?? "GET",
					headers: request.header === undefined ? {} : { [WORKSPACE_HEADER]: request.header },
				}),
			),
		),
		Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
		Effect.provideService(HttpRouter.RouteContext, {
			params: {},
			route: HttpRouter.route("GET", "/v1/agents", HttpServerResponse.empty()),
		}),
		Effect.provideService(References.CurrentLogAnnotations, { request_id: REQUEST_ID }),
		Effect.scoped,
		Effect.ensuring(Effect.sync(() => tenants.close())),
	)
}

const named = (way: Way) => (way === "header" ? { header: ID } : { pinned: ID })
const refusal = (type: string, message: string, extra: Readonly<Record<string, string>> = {}) => ({
	type: "error",
	error: { type, message, ...extra },
	request_id: REQUEST_ID,
})
const NOT_FOUND = refusal("not_found_error", `Workspace ${ID} not found.`, {
	code: "resource_not_found",
	resource_id: ID,
})
const ARCHIVED = refusal(
	"conflict_error",
	`Workspace ${ID} is archived and cannot be mutated until restored.`,
	{ code: "resource_archived", resource_id: ID },
)
const ERASING = refusal("conflict_error", `Workspace ${ID} is being erased.`)

const ways: ReadonlyArray<Way> = ["header", "pinned key"]

describe.each(ways)("A workspace named by its %s", (way) => {
	it.each([
		{ state: "missing", method: "GET", expected: NOT_FOUND },
		{ state: "missing", method: "POST", expected: NOT_FOUND },
		{ state: "erased", method: "GET", expected: NOT_FOUND },
		{ state: "erased", method: "POST", expected: NOT_FOUND },
		{ state: "erasing", method: "GET", expected: ERASING },
		{ state: "erasing", method: "POST", expected: ERASING },
		{ state: "archived", method: "POST", expected: ARCHIVED },
		{ state: "archived", method: "PUT", expected: ARCHIVED },
		{ state: "archived", method: "PATCH", expected: ARCHIVED },
		{ state: "archived", method: "DELETE", expected: ARCHIVED },
	] as const)("refuses $method while it is $state, and does not count it", async (at) => {
		const { answered, counted } = await Effect.runPromise(
			answer(at.state, { ...named(way), method: at.method }),
		)
		expect(answered).toEqual(at.expected)
		expect(counted).toEqual([])
	})

	it.each([
		{ state: "active", method: "GET", path: "/v1/agents" },
		{ state: "active", method: "POST", path: "/v1/agents" },
		{ state: "archived", method: "GET", path: "/v1/agents" },
		{ state: "archived", method: "POST", path: `/v1/workspaces/${ID}/restore` },
		{ state: "archived", method: "DELETE", path: `/v1/workspaces/${ID}` },
	] as const)("lets $method $path through while it is $state, counted once", async (at) => {
		const { answered, counted } = await Effect.runPromise(
			answer(at.state, { ...named(way), method: at.method, path: at.path }),
		)
		expect(answered).toBe(ID)
		expect(counted).toHaveLength(1)
		expect(counted[0]?.[0]).toBe(ID)
	})
})

describe("Which workspace a request runs in", () => {
	it.each([
		{ how: "without a header", request: {} },
		{ how: "with a blank header", request: { header: "  " } },
		{ how: "with the default in the header", request: { header: DEFAULT_WORKSPACE_ID } },
		{ how: "with a key pinned to it", request: { pinned: DEFAULT_WORKSPACE_ID } },
	])("is the default one $how", async ({ request }) => {
		expect(await Effect.runPromise(answer("missing", request))).toEqual({
			answered: DEFAULT_WORKSPACE_ID,
			counted: [[DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_REQUESTS_PER_MINUTE]],
		})
	})

	it.each(["active", "erasing", "missing"] as const)(
		"is never another one than the key's, and the refusal does not tell the other is %s",
		async (state) => {
			const pinned = WorkspaceId.make(OTHER)
			const expected = refusal(
				"permission_error",
				`This API key is scoped to workspace ${OTHER} and cannot access ${ID}.`,
			)
			for (const request of [
				{ pinned, header: ID },
				{ pinned, path: `/v1/workspaces/${ID}` },
			]) {
				const { answered, counted } = await Effect.runPromise(answer(state, request))
				expect(answered).toEqual(expected)
				expect(counted).toEqual([])
			}
		},
	)

	it("refuses a header that is no workspace ID", async () => {
		const { answered, counted } = await Effect.runPromise(answer("missing", { header: "bad/path" }))
		expect(answered).toMatchObject({ error: { type: "invalid_request_error" } })
		expect(counted).toEqual([])
	})
})
