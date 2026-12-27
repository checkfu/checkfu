import { WORKSPACE_PROMPT } from "../src/Workspace/WorkspacePolicy.ts"
import { Harness, SessionId } from "@checkfu/domain/Session"
import { MAX_MODEL_ID_LENGTH } from "@checkfu/pi/providers"
import {
	AgentId,
	AgentVersionId,
	MAX_AGENT_DESCRIPTION_LENGTH,
	MAX_AGENT_NAME_LENGTH,
	MAX_AGENT_SYSTEM_LENGTH,
	NO_AGENT_SUBAGENTS,
} from "@checkfu/domain/Agent"
import {
	NO_AGENT_TOOLS,
	NO_MCP_SERVERS,
	MAX_AGENT_TOOLS_TEXT_LENGTH,
	MAX_MCP_SERVERS_TEXT_LENGTH,
} from "@checkfu/domain/Mcp"
import {
	EnvironmentBuild,
	DEFAULT_WORKSPACE_ID,
	MAX_CUSTOM_TOOLS,
	MAX_CUSTOM_TOOL_DESCRIPTION_LENGTH,
	MAX_DOCKERFILE_BYTES,
	MAX_ENVIRONMENT_FILE_BYTES,
	MAX_ENVIRONMENT_FILES_BYTES,
	MAX_MCP_SERVERS,
	MAX_MCP_SERVER_NAME_LENGTH,
	MAX_MCP_SERVER_URL_LENGTH,
} from "@checkfu/sdk/Schemas"
import {
	EnvironmentId,
	MAX_ENVIRONMENT_DESCRIPTION_LENGTH,
	MAX_ENVIRONMENT_NAME_LENGTH,
} from "@checkfu/domain/Environment"
import { MAX_SESSION_INITIAL_MESSAGES_BYTES } from "@checkfu/sdk/Limits"
import { describe, expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { makeWebhooksTestSupport } from "./helpers/WebhookTestLayer.ts"
import { AgentResource, CheckfuApi, ListAgentVersionsResponse } from "../src/Http/Api.ts"
import { IsSupportedAgentModel, makeApiHandler } from "../src/Http/Router.ts"
import { MAX_AGENT_BODY_BYTES, MAX_REQUEST_BODY_BYTES } from "../src/Http/HttpHelpers.ts"
import { LIST_PAGE_BYTES, hydratePage } from "../src/Http/Listing.ts"
import { AgentVersionLookupTimeout } from "../src/Harness/SessionHarness.ts"
import { makeTurnExecutorLayer } from "./helpers/TurnExecutorLayer.ts"
import { HarnessCallFailed, HarnessLimits } from "../src/HarnessCall.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import type { TenantStub } from "../src/Tenant/TenantClient.ts"
import {
	AUTH_HEADERS,
	checkfuWithHarness,
	extractLastUserText,
	makeApiTestClient,
	makeApiTestHttpClient,
	makeAssistantReply,
	makePiDurableTestLayer,
	makeScriptedPiModels,
	openApiDocument,
	readSseUntil,
	sendAndSettle,
	sendRequest,
	TEST_API_KEY,
	TestRuntimeContext,
	runSessionTurn,
} from "./helpers/ApiHarness.ts"
import {
	createInMemoryPiDurableBackend,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "@checkfu/pi/testing/pi"
import { VaultsTestLive } from "./helpers/VaultsHarness.ts"
import {
	fullAsciiInitialMessages,
	mixedInitialMessagesAt,
} from "./helpers/SessionInitialMessages.ts"

const makeDirectDoLayer = (
	executorLayer: ReturnType<typeof makeTurnExecutorLayer>,
	limits: {
		readonly attempts: number
		readonly baseDelay: Duration.Input
		readonly interruptTimeout: Duration.Input
		readonly settleMargin: Duration.Input
	},
) => {
	const core = checkfuWithHarness(executorLayer)
	const webhooks = makeWebhooksTestSupport(core)
	return webhooks.layer.pipe(
		Layer.provideMerge(core),
		Layer.provideMerge(Layer.succeed(HarnessLimits, limits)),
		Layer.provideMerge(VaultsTestLive),
		Layer.provideMerge(TestRuntimeContext),
		Layer.provideMerge(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					CHECKFU_API_KEY: TEST_API_KEY,
					OPENAI_API_KEY: "sk-openai-test",
					ANTHROPIC_API_KEY: "sk-anthropic-test",
				}),
			),
		),
	)
}

describe("Agent and environment lifecycle, versioning, and projection consistency", () => {
	it("searches the whole resource catalog by the current name before pagination", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 0, 0),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const request = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, { method, path, body, headers: AUTH_HEADERS })
					type Resource = { id: string; name: string; version: number; created_at: string }
					const read = <T>(response: Response, status: number) => {
						expect(response.status).toBe(status)
						return Effect.promise(() => response.json() as Promise<T>)
					}
					for (const kind of ["agents", "environments"] as const) {
						const path = `/v1/${kind}`
						const create = (name: string) =>
							Effect.flatMap(
								request("POST", path, {
									name,
									...(kind === "agents" ? { model: "gpt-4o-mini" } : {}),
								}),
								(response) => read<Resource>(response, 201),
							)
						const list = (name?: string, page?: string, includeArchived = false) => {
							const query = new URLSearchParams({ limit: "1", order: "asc" })
							if (name !== undefined) {
								query.set("name", name)
							}
							if (page !== undefined) {
								query.set("page", page)
							}
							if (includeArchived) {
								query.set("include_archived", "true")
							}
							return Effect.flatMap(request("GET", `${path}?${query}`), (response) =>
								read<{ data: Array<Resource>; next_page: string | null }>(response, 200),
							)
						}

						const unfiltered = yield* create("Unrelated")
						const firstMatch = yield* create("Café %_! North")
						const renamed = yield* create("Original destination")
						yield* create("Café abc Decoy")
						const updated = yield* read<Resource>(
							yield* request("POST", `${path}/${renamed.id}`, {
								version: 1,
								name: "Café %_! South",
							}),
							200,
						)
						const term = "  cafe\u0301 %_! "
						expect((yield* list()).data.map(({ id }) => id)).toEqual([unfiltered.id])
						const first = yield* list(term)
						expect(first.data.map(({ id }) => id)).toEqual([firstMatch.id])
						expect(first.next_page).not.toBeNull()
						const next = yield* list(term, first.next_page ?? undefined)
						expect(next.data).toMatchObject([
							{
								id: renamed.id,
								name: updated.name,
								version: 2,
								created_at: renamed.created_at,
							},
						])
						expect(next.next_page).toBeNull()
						expect((yield* list("Original destination")).data).toEqual([])
						expect((yield* request("POST", `${path}/${firstMatch.id}/archive`)).status).toBe(200)
						expect((yield* list(term)).data.map(({ id }) => id)).toEqual([renamed.id])
						expect((yield* list(term, undefined, true)).data.map(({ id }) => id)).toEqual([
							firstMatch.id,
						])
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("commits metadata patches under the version guard and keeps historical maps", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const agents = "/v1/agents"
					const request = (path: string, body?: Schema.JsonObject) =>
						sendRequest(fetch, {
							method: body === undefined ? "GET" : "POST",
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const initial = { name: "Support", model: "gpt-4o-mini" }
					for (const key of ["", "x".repeat(65)]) {
						const invalid = yield* request(agents, {
							...initial,
							metadata: { [key]: "value" },
						})
						expect(invalid.status).toBe(400)
					}
					const original = { team: "support", queue: "inbox" }
					const created = yield* request(agents, { ...initial, metadata: original })
					expect(created.status).toBe(201)
					const agent = yield* Effect.promise(() => created.json() as Promise<{ id: string }>)
					expect(agent).toMatchObject({ version: 1, metadata: original })
					const path = `${agents}/${agent.id}`
					const changed = yield* request(path, {
						version: 1,
						metadata: { team: "operations", queue: null, region: "eu" },
					})
					expect(changed.status).toBe(200)
					const current = { team: "operations", region: "eu" }
					expect(yield* Effect.promise(() => changed.json())).toMatchObject({
						version: 2,
						metadata: current,
					})
					const stale = yield* request(path, { version: 1, metadata: { region: "us" } })
					expect(stale.status).toBe(409)
					const tooMany = yield* request(path, {
						metadata: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`key${i}`, "v"])),
					})
					expect(tooMany.status).toBe(400)
					const noChange = yield* request(path, {
						metadata: { region: "eu", never_present: null },
					})
					expect(yield* Effect.promise(() => noChange.json())).toMatchObject({
						version: 2,
						metadata: current,
					})
					const renamed = yield* request(path, { name: "Operations" })
					expect(yield* Effect.promise(() => renamed.json())).toMatchObject({
						version: 3,
						metadata: current,
					})
					const cleared = yield* request(path, { version: 3, metadata: null })
					const updated = yield* Effect.promise(() => cleared.json() as Promise<object>)
					expect(updated).toMatchObject({ version: 4 })
					expect(updated).toMatchObject({ metadata: {} })
					const head = yield* request(path)
					expect(yield* Effect.promise(() => head.json())).toMatchObject({ metadata: {} })
					const v1 = yield* request(`${path}?version=1`)
					expect(yield* Effect.promise(() => v1.json())).toMatchObject({ metadata: original })
					const v2 = yield* request(`${path}?version=2`)
					expect(yield* Effect.promise(() => v2.json())).toMatchObject({ metadata: current })
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps an agent's git identity in its versions, and clears it with null", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const request = (path: string, body?: Schema.JsonObject) =>
						Effect.flatMap(
							sendRequest(fetch, {
								method: body === undefined ? "GET" : "POST",
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							}),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									body: (await response.json()) as {
										readonly id?: string
										readonly git_identity?: object
									},
								})),
						)
					const identity = { name: "Ada Lovelace", email: "ada@example.com" }
					for (const git_identity of [
						{ name: "Ada", email: "not an email" },
						{ name: "Ada <ada@example.com>", email: "ada@example.com" },
						{ name: "", email: "ada@example.com" },
					]) {
						const refused = yield* request("/v1/agents", {
							name: "Writer",
							model: "gpt-4o-mini",
							git_identity,
						})
						expect(refused.status).toBe(400)
					}
					const created = yield* request("/v1/agents", {
						name: "Writer",
						model: "gpt-4o-mini",
						git_identity: identity,
					})
					expect(created.status).toBe(201)
					expect(created.body).toMatchObject({ version: 1, git_identity: identity })
					const path = `/v1/agents/${created.body.id ?? ""}`
					const same = yield* request(path, { git_identity: identity })
					expect(same.body).toMatchObject({ version: 1 })
					const cleared = yield* request(path, { git_identity: null })
					expect(cleared.body).toMatchObject({ version: 2 })
					expect(cleared.body.git_identity).toBeUndefined()
					expect((yield* request(`${path}?version=1`)).body).toMatchObject({
						git_identity: identity,
					})
					expect((yield* request(`${path}?version=2`)).body.git_identity).toBeUndefined()
					const plain = yield* request("/v1/agents", { name: "Plain", model: "gpt-4o-mini" })
					expect(plain.body.git_identity).toBeUndefined()
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("accepts minimal cloud configuration while materializing and preserving networking", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const path = "/v1/environments"
					const post = (path: string, body: Schema.JsonObject) =>
						sendRequest(fetch, {
							method: "POST",
							path,
							headers: AUTH_HEADERS,
							body,
						})
					const created = yield* post(path, {
						name: "Cloud",
						config: { type: "cloud" },
						metadata: { team: "support", blank: "" },
					})
					expect(created.status).toBe(201)
					const environment = yield* Effect.promise(() => created.json() as Promise<{ id: string }>)
					expect(environment).toMatchObject({
						version: 1,
						metadata: { team: "support" },
						config: { type: "cloud", networking: { type: "unrestricted" } },
					})
					const network = {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: ["docs.example.test"],
					}
					const updatePath = `${path}/${environment.id}`
					const invalidMetadata = yield* post(updatePath, { version: 1, metadata: { "": null } })
					expect(invalidMetadata.status).toBe(400)
					const limited = yield* post(updatePath, {
						version: 1,
						metadata: { team: "", region: "west" },
						config: {
							type: "cloud",
							networking: { type: "limited", allowed_hosts: ["docs.example.test"] },
						},
					})
					expect(
						limited.status,
						JSON.stringify(yield* Effect.promise(() => limited.clone().json())),
					).toBe(200)
					const retained = yield* post(updatePath, {
						version: 2,
						name: "Restricted Cloud",
						config: { type: "cloud" },
					})
					expect(retained.status).toBe(200)
					const body = yield* Effect.promise(
						() => retained.json() as Promise<{ metadata?: unknown }>,
					)
					expect(body).toMatchObject({
						name: "Restricted Cloud",
						version: 3,
						config: { type: "cloud", networking: network },
					})
					expect(body.metadata).toEqual({ region: "west" })
					const setup = { script: "printf ready" }
					const setupOnly = yield* post(updatePath, { version: 3, config: { setup } })
					expect(
						setupOnly.status,
						JSON.stringify(yield* Effect.promise(() => setupOnly.clone().json())),
					).toBe(200)
					expect(yield* Effect.promise(() => setupOnly.json())).toMatchObject({
						version: 4,
						config: { type: "cloud", networking: network, setup },
					})
					const config = { type: "cloud", networking: { type: "unrestricted" } }
					const replaced = yield* post(updatePath, { version: 4, config })
					expect(replaced.status).toBe(200)
					const result = yield* Effect.promise(
						() => replaced.json() as Promise<{ config: unknown }>,
					)
					expect(result.config).toEqual(config)
					const invalid = yield* post(updatePath, {
						version: 5,
						config: { type: "cloud", networking: null },
					})
					expect(invalid.status).toBe(400)
					const stale = yield* post(updatePath, { version: 2, metadata: { region: null } })
					expect(stale.status).toBe(409)
					const audit = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/audit?limit=100",
						headers: AUTH_HEADERS,
					})
					const records = (yield* Effect.promise(() => audit.json())) as {
						readonly data: ReadonlyArray<{
							readonly action: string
							readonly resource_id: string
							readonly detail: unknown
						}>
					}
					expect(
						records.data
							.filter((record) => record.resource_id === environment.id)
							.map(({ action, detail }) => ({ action, detail }))
							.toReversed(),
					).toEqual([
						{
							action: "environment.created",
							detail: { name: "Cloud", type: "cloud", networking: { type: "unrestricted" } },
						},
						{
							action: "environment.networking_changed",
							detail: { from: { type: "unrestricted" }, to: network },
						},
						{
							action: "environment.networking_changed",
							detail: { from: network, to: { type: "unrestricted" } },
						},
					])
					const hosts = (allowed_hosts: ReadonlyArray<string>) =>
						post(path, {
							name: "Hosts",
							config: { type: "cloud", networking: { ...network, allowed_hosts } },
						})
					for (const entry of ["https://x.com", "x.com/path", " x.com", "*.example.com"]) {
						const refused = yield* hosts(["ok.example.test", entry])
						const refusal = yield* Effect.promise(
							() => refused.json() as Promise<{ error: { message: string } }>,
						)
						expect([entry, refused.status]).toEqual([entry, 400])
						expect(refusal.error.message).toContain(`${JSON.stringify(entry)} is not a host`)
						expect(refusal.error.message).toContain("allowed_hosts")
					}
					const normalized = yield* hosts(["EXAMPLE.com", "10.0.0.1", "localhost:8080"])
					expect(normalized.status).toBe(201)
					expect(yield* Effect.promise(() => normalized.json())).toMatchObject({
						config: {
							networking: { allowed_hosts: ["example.com", "10.0.0.1", "localhost:8080"] },
						},
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("imports a Dockerfile as an environment config that saves, listing or refusing the lines it cannot map", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const dockerfile = [
			"# syntax=docker/dockerfile:1",
			"FROM node:22-bookworm AS app",
			"ENV NODE_ENV=production PORT=3000",
			"RUN apt-get update && \\",
			"    apt-get install -y --no-install-recommends git ripgrep=14.1.1-1 && \\",
			"    rm -rf /var/lib/apt/lists/*",
			"RUN npm install -g pnpm@9.12.0 && pip install httpie==3.2.4",
			"WORKDIR /workspace/app",
			"COPY --chmod=755 start.sh ./bin/",
			"RUN pnpm config set store-dir /tmp/store",
			'RUN ["node", "--version"]',
			"EXPOSE 3000",
			'CMD ["node", "server.js"]',
		].join("\n")
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const post = (path: string, body: Schema.JsonObject) =>
						Effect.flatMap(
							sendRequest(fetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									body: (await response.json()) as Schema.JsonObject & {
										config: Schema.JsonObject
										error: { message: string }
									},
								})),
						)
					const imported = yield* post("/v1/environments/import-dockerfile", {
						dockerfile,
						context_files: { "start.sh": "#!/bin/sh\nexec node server.js\n" },
					})
					expect(imported.status).toBe(200)
					expect(imported.body).toEqual({
						type: "dockerfile_import",
						base_image: "node:22-bookworm",
						config: {
							type: "cloud",
							packages: {
								apt: ["git", "ripgrep=14.1.1-1"],
								npm: ["pnpm@9.12.0"],
								pip: ["httpie==3.2.4"],
							},
							env: { NODE_ENV: "production", PORT: "3000" },
							files: [
								{
									path: "/workspace/app/bin/start.sh",
									content: "#!/bin/sh\nexec node server.js\n",
									executable: true,
								},
							],
							setup: {
								steps: [
									{ command: "mkdir -p /workspace/app" },
									{ command: "pnpm config set store-dir /tmp/store", cwd: "/workspace/app" },
									{ command: "node --version", cwd: "/workspace/app" },
								],
							},
						},
						unmapped: [
							{ line: 12, instruction: "EXPOSE", reason: expect.any(String) },
							{ line: 13, instruction: "CMD", reason: expect.any(String) },
						],
					})
					const saved = yield* post("/v1/environments", {
						name: "Imported",
						config: imported.body.config,
					})
					expect(saved.status).toBe(201)
					expect(saved.body.config).toMatchObject(imported.body.config)

					const ordered = yield* post("/v1/environments/import-dockerfile", {
						dockerfile: "FROM debian\nENV MODE=build\nRUN echo $MODE\nENV MODE=run",
						strict: true,
					})
					expect(ordered.status).toBe(200)
					expect(ordered.body.config).toMatchObject({
						env: { MODE: "run" },
						setup: { steps: [{ command: "echo $MODE", env: { MODE: "build" } }] },
					})
					const late = "FROM debian\nRUN echo $MODE\nENV MODE=run"
					const warned = yield* post("/v1/environments/import-dockerfile", { dockerfile: late })
					expect(warned.body).toMatchObject({ unmapped: [{ line: 3, instruction: "ENV" }] })
					expect(
						(yield* post("/v1/environments/import-dockerfile", { dockerfile: late, strict: true }))
							.status,
					).toBe(400)

					const strict = yield* post("/v1/environments/import-dockerfile", {
						dockerfile,
						strict: true,
					})
					expect(strict.status).toBe(400)
					expect(strict.body.error.message).toContain("line 9 (COPY)")
					expect(strict.body.error.message).toContain("line 13 (CMD)")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("takes files and a Dockerfile as large as their own limits, and lists such environments in pages", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const largest = "x".repeat(MAX_ENVIRONMENT_FILE_BYTES)
		const filesOf = (count: number) =>
			Array.from({ length: count }, (_, index) => ({ path: `/etc/${index}`, content: largest }))
		const full = MAX_ENVIRONMENT_FILES_BYTES / MAX_ENVIRONMENT_FILE_BYTES
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const request = <Body>(method: "GET" | "POST", path: string, body?: Schema.JsonObject) =>
						Effect.flatMap(
							sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							}),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									body: (await response.json()) as Body,
								})),
						)
					const create = (count: number) =>
						request<{ readonly id: string; readonly error?: { readonly message: string } }>(
							"POST",
							"/v1/environments",
							{ name: "Large", config: { type: "cloud", files: filesOf(count) } },
						)
					type EnvironmentPage = {
						readonly data: ReadonlyArray<{ readonly id: string }>
						readonly next_page: string | null
					}
					const ids: Array<string> = []
					for (let index = 0; index < 9; index++) {
						const created = yield* create(full)
						expect(created.status).toBe(201)
						ids.push(created.body.id)
					}
					const updated = yield* request<{ readonly version: number }>(
						"POST",
						`/v1/environments/${ids[0] ?? ""}`,
						{ config: { type: "cloud", files: filesOf(full), env: { STAGE: "test" } } },
					)
					expect(updated.status).toBe(200)

					const listed: Array<string> = []
					let page: string | null = ""
					while (page !== null) {
						const { body }: { readonly body: EnvironmentPage } = yield* request<EnvironmentPage>(
							"GET",
							`/v1/environments${page === "" ? "" : `?page=${page}`}`,
						)
						listed.push(...body.data.map(({ id }) => id))
						page = body.next_page
					}
					expect(listed).toEqual(ids.toReversed())

					const imported = yield* request("POST", "/v1/environments/import-dockerfile", {
						dockerfile: `FROM node:22\n# ${"x".repeat(MAX_DOCKERFILE_BYTES - 16)}\n`,
					})
					expect(imported.status).toBe(200)

					const tooMany = yield* create(full + 1)
					expect(tooMany.status).toBe(400)
					expect(tooMany.body.error?.message).toContain(String(MAX_ENVIRONMENT_FILES_BYTES))
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps a self_hosted environment's type fixed, refuses machine credentials and takes a repository token", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const post = (path: string, body: Schema.JsonObject) =>
						Effect.flatMap(
							sendRequest(fetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									body: (await response.json()) as {
										id: string
										config: unknown
										resources: unknown
										error: { message: string }
									},
								})),
						)
					const limited = yield* post("/v1/environments", {
						name: "Runner",
						config: {
							type: "self_hosted",
							networking: {
								type: "limited",
								allow_mcp_servers: false,
								allow_package_managers: false,
								allowed_hosts: ["github.com"],
							},
						},
					})
					expect(limited.status).toBe(201)
					expect(limited.body.config).toMatchObject({
						networking: { type: "limited", allowed_hosts: ["github.com"] },
					})
					const created = yield* post("/v1/environments", {
						name: "Runner",
						config: { type: "self_hosted" },
					})
					expect(created.status).toBe(201)
					expect(created.body.config).toEqual({
						type: "self_hosted",
						networking: { type: "unrestricted" },
					})
					const path = `/v1/environments/${created.body.id}`
					const toCloud = yield* post(path, {
						config: { type: "cloud", networking: { type: "unrestricted" } },
					})
					expect(toCloud.status).toBe(400)
					expect(toCloud.body.error.message).toContain("type cannot change")
					const keptNetworking = yield* post(path, { config: { type: "cloud" } })
					expect(keptNetworking.status).toBe(400)
					const renamed = yield* post(path, {
						name: "Runner 2",
						config: { type: "self_hosted", setup: { script: "true" } },
					})
					expect(renamed.status).toBe(200)
					const agent = yield* post("/v1/agents", {
						name: "Agent",
						model: "anthropic/claude-sonnet-4-5",
					})
					expect(agent.status).toBe(201)
					const target = { agent: agent.body.id, environment_id: created.body.id }
					const admitted = yield* post("/v1/sessions", target)
					expect(admitted.status).toBe(201)
					const machine = yield* post("/v1/sessions", {
						...target,
						machine_credentials: [{ credential_id: "cred_missing", env: "GH_TOKEN" }],
					})
					expect(machine.status).toBe(400)
					expect(machine.body.error.message).toContain("Machine credentials")
					const repository = yield* post("/v1/sessions", {
						...target,
						resources: [
							{
								type: "github_repository",
								url: "https://github.com/acme/reports",
								authorization_token: "ghp_secret",
							},
						],
					})
					expect(repository.status).toBe(201)
					expect(repository.body.resources).toMatchObject([
						{ type: "github_repository", url: "https://github.com/acme/reports" },
					])
					expect(JSON.stringify(repository.body)).not.toContain("ghp_secret")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("sizes a cloud environment's machine and refuses a machine on a self_hosted one", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const post = (path: string, body: Schema.JsonObject) =>
						Effect.flatMap(
							sendRequest(fetch, { method: "POST", path, headers: AUTH_HEADERS, body }),
							(response) =>
								Effect.promise(async () => ({
									status: response.status,
									body: (await response.json()) as {
										id: string
										config: unknown
										error: { message: string }
									},
								})),
						)
					const machine = { instance_type: "standard-3", idle_timeout_seconds: 900 }
					const created = yield* post("/v1/environments", {
						name: "Large",
						config: { type: "cloud", machine },
					})
					expect(created.status).toBe(201)
					expect(created.body.config).toEqual({
						type: "cloud",
						networking: { type: "unrestricted" },
						machine,
					})
					const path = `/v1/environments/${created.body.id}`
					const setup = { script: "true" }
					const kept = yield* post(path, { config: { type: "cloud", setup } })
					expect(kept.status).toBe(200)
					expect(kept.body.config).toEqual({
						type: "cloud",
						networking: { type: "unrestricted" },
						setup,
						machine,
					})
					const smaller = { instance_type: "standard-1" }
					const resized = yield* post(path, { config: { type: "cloud", machine: smaller } })
					expect(resized.status).toBe(200)
					expect(resized.body.config).toMatchObject({ setup, machine: smaller })
					for (const invalid of [
						{ instance_type: "standard-5" },
						{ idle_timeout_seconds: 59 },
						{ idle_timeout_seconds: 3601 },
						{ idle_timeout_seconds: 90.5 },
					]) {
						const refused = yield* post(path, { config: { type: "cloud", machine: invalid } })
						expect(refused.status, JSON.stringify(invalid)).toBe(400)
					}
					const selfHosted = yield* post("/v1/environments", {
						name: "Runner",
						config: { type: "self_hosted", machine: { instance_type: "standard-2" } },
					})
					expect(selfHosted.status).toBe(400)
					expect(selfHosted.body.error.message).toContain("machine applies only to a cloud")
					const runner = yield* post("/v1/environments", {
						name: "Runner",
						config: { type: "self_hosted" },
					})
					expect(runner.status).toBe(201)
					const sized = yield* post(`/v1/environments/${runner.body.id}`, {
						config: { type: "self_hosted", machine: { idle_timeout_seconds: 120 } },
					})
					expect(sized.status).toBe(400)
					expect(sized.body.error.message).toContain("machine applies only to a cloud")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("uses one environment config for workspace setup, preparation and MCP until the next turn", async () => {
		const preparing = Deferred.makeUnsafe<void>()
		const release = Deferred.makeUnsafe<void>()
		const { layer, closeAll, preparedWorkspaces, requests } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{
				beforePrepare: (turn) =>
					turn === 1
						? Deferred.succeed(preparing, undefined).pipe(Effect.andThen(Deferred.await(release)))
						: Effect.void,
			},
		)
		const network = (allowed_hosts: ReadonlyArray<string>, allow_mcp_servers: boolean) => ({
			type: "limited",
			allow_mcp_servers,
			allow_package_managers: false,
			allowed_hosts,
		})
		const initial = network(["docs.mcp.example"], true)
		const updated = network(["new.example"], false)
		const firstSetup = { script: "printf first" }
		const nextSetup = { script: "printf next" }
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const post = (path: string, body: Schema.JsonObject) =>
						sendRequest(fetch, { method: "POST", path, body, headers: AUTH_HEADERS })
					const create = (path: string, body: Schema.JsonObject) =>
						Effect.gen(function* () {
							const response = yield* post(path, body)
							expect(response.status).toBe(201)
							return yield* Effect.promise(
								() => response.json() as Promise<{ readonly id: string }>,
							)
						})
					const agent = yield* create("/v1/agents", {
						name: "Researcher",
						model: "gpt-4o-mini",
						mcp_servers: [{ type: "url", name: "docs", url: "https://docs.mcp.example/mcp" }],
					})
					const env = yield* create("/v1/environments", {
						name: "Workspace",
						config: { type: "cloud", networking: initial, setup: firstSetup },
					})
					const session = yield* create("/v1/sessions", { agent: agent.id, environment_id: env.id })
					const first = yield* sendAndSettle(fetch, session.id, ["First."], 1).pipe(
						Effect.forkChild,
					)
					yield* Deferred.await(preparing)
					const changed = yield* post(`/v1/environments/${env.id}`, {
						version: 1,
						config: { type: "cloud", networking: updated, setup: nextSetup },
					})
					expect(changed.status).toBe(200)
					yield* Deferred.succeed(release, undefined)
					yield* Fiber.join(first)
					yield* sendAndSettle(fetch, session.id, ["Second."], 2)
					expect(preparedWorkspaces.map(({ allowedHosts }) => allowedHosts)).toEqual([
						initial.allowed_hosts,
						updated.allowed_hosts,
					])
					expect(preparedWorkspaces.map(({ setup }) => setup)).toEqual([firstSetup, nextSetup])
					expect(requests.map(({ mcp }) => mcp?.networking)).toEqual([initial, updated])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await Effect.runPromise(Deferred.succeed(release, undefined))
			await closeAll()
		}
	})

	it("saves named services, validates their probes and lets an update clear them", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const post = (path: string, body: Schema.JsonObject) =>
						sendRequest(fetch, { method: "POST", path, body, headers: AUTH_HEADERS })
					const service = {
						name: "cache",
						command: "serve",
						restart: "always",
						ready: { tcp_port: 3000, timeout_seconds: 4 },
					}
					const create = (services: Array<Schema.JsonObject>) =>
						post("/v1/environments", { name: "Services", config: { type: "cloud", services } })
					const created = yield* create([service])
					expect(created.status).toBe(201)
					const response = (yield* Effect.promise(() => created.json())) as { id: string }
					expect(response).toMatchObject({ config: { services: [service] } })
					for (const invalid of [
						[service, service],
						[{ ...service, name: "../oops" }],
						[{ ...service, ready: { ...service.ready, command: "true" } }],
						[{ ...service, ready: { timeout_seconds: 1 } }],
						[{ ...service, ready: { tcp_port: 65_536, timeout_seconds: 1 } }],
						Array.from({ length: 9 }, (_, i) => ({ ...service, name: "s" + i })),
					]) {
						expect((yield* create(invalid)).status).toBe(400)
					}
					const path = `/v1/environments/${response.id}`
					const kept = yield* post(path, { config: { env: { X: "1" } } })
					expect(yield* Effect.promise(() => kept.json())).toMatchObject({
						config: { services: [service] },
					})
					const cleared = yield* post(path, { config: { services: [] } })
					expect(yield* Effect.promise(() => cleared.json())).toMatchObject({
						config: { services: [] },
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
	it("saves the default readiness timeout and restart of a service that leaves them out", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const send = (path: string, body: Schema.JsonObject) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method: "POST",
								path,
								body,
								headers: AUTH_HEADERS,
							})
							const answer = (yield* Effect.promise(() => response.json())) as { id: string }
							return { status: response.status, body: answer }
						})
					const service = { name: "cache", command: "serve", ready: { tcp_port: 3000 } }
					const saved = {
						...service,
						ready: { tcp_port: 3000, timeout_seconds: 30 },
						restart: "on_failure",
					}
					const created = yield* send("/v1/environments", {
						name: "Services",
						config: { type: "cloud", services: [service] },
					})
					expect(created).toMatchObject({ status: 201, body: { config: { services: [saved] } } })
					const path = `/v1/environments/${created.body.id}`
					const renamed = { ...service, name: "queue" }
					expect(yield* send(path, { config: { services: [renamed] } })).toMatchObject({
						status: 200,
						body: { version: 2, config: { services: [{ ...saved, name: "queue" }] } },
					})
					const full = { networking: { type: "unrestricted" }, services: [service] }
					expect(yield* send(path, { config: full })).toMatchObject({
						status: 200,
						body: { version: 3, config: { services: [saved] } },
					})

					// Together with the defaults, what is saved would no longer fit.
					const wide = Array.from({ length: 7 }, (_, index) => ({
						...service,
						name: `s${index}`,
						env: { A: "x".repeat(4096), B: "x".repeat(4096) },
					}))
					const room = 65_536 - JSON.stringify([...wide, { ...service, command: "" }]).length
					expect(
						yield* send(path, {
							config: { services: [...wide, { ...service, command: "x".repeat(room) }] },
						}),
					).toMatchObject({ status: 400 })
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps the version of an environment when an update changes nothing", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const send = (path: string, body: Schema.JsonObject) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method: "POST",
								path,
								body,
								headers: AUTH_HEADERS,
							})
							return (yield* Effect.promise(() => response.json())) as {
								id: string
								version: number
								updated_at: string
							}
						})
					const config = {
						type: "cloud",
						networking: { type: "unrestricted" },
						env: { B: "2", A: "1" },
					}
					const created = yield* send("/v1/environments", {
						name: "Same",
						description: "As it was",
						metadata: { team: "core" },
						config,
					})
					const path = `/v1/environments/${created.id}`
					for (const body of [
						{},
						{ config: {} },
						{ version: 1, name: "Same", description: "As it was" },
						{ metadata: { team: "core" } },
						{ config: { env: { A: "1", B: "2" } } },
						{ config },
					]) {
						expect(yield* send(path, body)).toEqual(created)
					}
					expect(yield* send(path, { config: { env: {} } })).toMatchObject({ version: 2 })
					expect(yield* send(path, { description: null })).toMatchObject({ version: 3 })
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("reports cloud builds before a first session and refuses rebuilds without setup", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const post = (path: string, body?: Schema.JsonObject) =>
						sendRequest(fetch, { method: "POST", path, body, headers: AUTH_HEADERS })
					const create = (config: Schema.JsonObject) =>
						Effect.gen(function* () {
							const response = yield* post("/v1/environments", { name: "Build", config })
							expect(response.status).toBe(201)
							const { id } = (yield* Effect.promise(() => response.json())) as {
								readonly id: string
							}
							return `/v1/environments/${id}`
						})
					const config = { type: "cloud", networking: { type: "unrestricted" } }
					const empty = yield* create(config)
					expect((yield* post(empty + "/rebuild", {})).status).toBe(400)
					const busy = yield* create({ ...config, setup: { script: "sleep 60" } })
					const second = yield* post(busy + "/rebuild", {})
					expect(second.status).toBe(409)
					expect(yield* Effect.promise(() => second.text())).toContain(
						"running since 2026-01-01T00:00:00.000Z",
					)
					const path = yield* create({ ...config, setup: { script: "exit 1" } })
					const read = Effect.gen(function* () {
						const response = yield* sendRequest(fetch, {
							method: "GET",
							path,
							headers: AUTH_HEADERS,
						})
						return yield* Schema.decodeUnknownEffect(Schema.Struct({ build: EnvironmentBuild }))(
							yield* Effect.promise(() => response.json()),
						)
					})
					expect(yield* read).toMatchObject({ build: { state: "never_built" } })
					const failed = yield* post(path + "/rebuild", {})
					expect(failed.status).toBe(200)
					expect(yield* read).toMatchObject({
						build: { state: "failed", error_code: "script", log_tail: "Exit code 1." },
					})
					expect(
						(yield* post(path, { version: 1, config: { ...config, setup: { script: "true" } } }))
							.status,
					).toBe(200)
					expect(yield* read).toMatchObject({ build: { state: "never_built" } })
					const rebuilt = yield* post(path + "/rebuild", {})
					expect(yield* Effect.promise(() => rebuilt.json())).toMatchObject({ state: "ready" })
					expect(yield* read).toMatchObject({ build: { state: "ready" } })
					expect((yield* post(path + "/archive")).status).toBe(200)
					expect((yield* post(path + "/rebuild", {})).status).toBe(409)
				}).pipe(Effect.provide(layer), Effect.scoped),
			)
		} finally {
			await closeAll()
		}
	})

	it("saves environment setup and refuses packages its networking cannot reach", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const packages = { npm: ["@scope/cli@1.2.3"] }
		const setup = { script: "cli --version" }
		const limited = {
			type: "limited",
			allow_mcp_servers: false,
			allow_package_managers: false,
			allowed_hosts: [],
		}
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const post = (path: string, body: Schema.JsonObject) =>
						sendRequest(fetch, { method: "POST", path, body, headers: AUTH_HEADERS })
					const refused = yield* post("/v1/environments", {
						name: "Blocked",
						config: { type: "cloud", networking: limited, packages, setup },
					})
					expect(refused.status).toBe(400)
					expect(JSON.stringify(yield* Effect.promise(() => refused.json()))).toContain(
						"allow_package_managers",
					)
					const injected = yield* post("/v1/environments", {
						name: "Injected",
						config: {
							type: "cloud",
							networking: { type: "unrestricted" },
							packages: { apt: ["; rm -rf /"] },
						},
					})
					expect(injected.status).toBe(400)

					const created = yield* post("/v1/environments", {
						name: "Tools",
						config: { type: "cloud", networking: { type: "unrestricted" }, packages, setup },
					})
					expect(created.status).toBe(201)
					const env = (yield* Effect.promise(() => created.json())) as {
						readonly id: string
						readonly config: unknown
					}
					expect(env.config).toEqual({
						type: "cloud",
						networking: { type: "unrestricted" },
						packages,
						setup,
					})
					const blockedUpdate = yield* post(`/v1/environments/${env.id}`, {
						version: 1,
						config: { type: "cloud", networking: limited, packages, setup },
					})
					expect(blockedUpdate.status).toBe(400)
					expect(JSON.stringify(yield* Effect.promise(() => blockedUpdate.json()))).toContain(
						"cannot reach registry.npmjs.org",
					)

					const restricted = yield* post("/v1/environments", {
						name: "Restricted setup",
						config: { type: "cloud", networking: limited },
					})
					expect(restricted.status).toBe(201)
					const { id: restrictedId } = (yield* Effect.promise(() => restricted.json())) as {
						readonly id: string
					}
					expect(
						(yield* post(`/v1/environments/${restrictedId}`, {
							version: 1,
							config: { type: "cloud", packages },
						})).status,
					).toBe(400)
					const scriptOnly = { script: "printf ready" }
					const addedSetup = yield* post(`/v1/environments/${restrictedId}`, {
						version: 1,
						config: { type: "cloud", setup: scriptOnly },
					})
					expect(addedSetup.status).toBe(200)
					expect(yield* Effect.promise(() => addedSetup.json())).toMatchObject({
						version: 2,
						config: { type: "cloud", networking: limited, setup: scriptOnly },
					})

					const pip = { pip: ["httpie==3.2.4"] }
					const addedPackages = yield* post(`/v1/environments/${env.id}`, {
						config: { type: "cloud", packages: pip },
					})
					expect(addedPackages.status).toBe(200)
					expect(yield* Effect.promise(() => addedPackages.json())).toMatchObject({
						version: 2,
						config: { type: "cloud", networking: { type: "unrestricted" }, packages: pip, setup },
					})

					const variables = { NODE_ENV: "test", APP_REGION: "eu-west" }
					const addedEnv = yield* post(`/v1/environments/${env.id}`, {
						config: { type: "cloud", env: variables },
					})
					expect(addedEnv.status).toBe(200)
					expect(yield* Effect.promise(() => addedEnv.json())).toMatchObject({
						version: 3,
						config: { packages: pip, setup, env: variables },
					})
					const keptEnv = yield* post(`/v1/environments/${env.id}`, {
						config: { type: "cloud", setup: scriptOnly },
					})
					expect(yield* Effect.promise(() => keptEnv.json())).toMatchObject({
						config: { setup: scriptOnly, env: variables },
					})
					for (const wrong of [
						{ CHECKFU_TOKEN: "x" },
						{ "1BAD": "x" },
						{ "NO-DASH": "x" },
						{ LONG: "x".repeat(4097) },
						Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`V${i}`, "x"])),
					]) {
						const refusedEnv = yield* post(`/v1/environments/${env.id}`, {
							config: { type: "cloud", env: wrong },
						})
						expect(refusedEnv.status, JSON.stringify(Object.keys(wrong).slice(0, 1))).toBe(400)
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("resolves arbitrary stored AgentVersionIds (not synthetic agentId:vN) and rejects missing/archived resources", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, `CustomVersion: ${extractLastUserText(context)}`, 4, 2),
		)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const tenants = yield* TenantClient
					const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)

					const customAgentId = AgentId.make("agent_custom_001")
					const customVersionId = AgentVersionId.make("aver_custom_001")
					yield* tenant.createAgentV2({
						id: customAgentId,
						workspace_id: DEFAULT_WORKSPACE_ID,
						version_id: customVersionId,
						name: "Custom Version Agent",
						harness: "pi",
						replies_only: false,
						model_id: "anthropic/claude-sonnet-4-5",
						provider_credential_id: "",
						model_effort: "",
						has_system: true,
						system: "Custom system prompt.",
						has_description: false,
						description: "",
						mcp_servers: NO_MCP_SERVERS,
						tools: NO_AGENT_TOOLS,
						skills: "[]",
						skill_history: "[]",
						subagents: NO_AGENT_SUBAGENTS,
						metadata_json: "{}",
					})
					yield* tenants.directory.registerAgentDirectory(customAgentId, DEFAULT_WORKSPACE_ID)

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Custom Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const sessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: {
							agent: { type: "agent", id: customAgentId, version: 1 },
							environment_id: env.id,
						},
					})
					expect(sessRes.status).toBe(201)
					const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

					const streamRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
						body: {
							events: [{ type: "user.message", content: [{ type: "text", text: "Ping" }] }],
						},
					})
					const frames = yield* Effect.promise(() =>
						readSseUntil(streamRes, (evt) => evt.type === "session.status_idle"),
					)
					expect(frames.find((f) => f.event === "agent.message")?.data.content).toEqual([
						{ type: "text", text: "CustomVersion: Ping" },
					])

					const delRes = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `/v1/environments/${env.id}`,
						headers: AUTH_HEADERS,
					})
					expect(delRes.status).toBe(200)
					const getDelRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/environments/${env.id}`,
						headers: AUTH_HEADERS,
					})
					expect(getDelRes.status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("uses committed agent and environment states immediately when admitting a session", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 0, 0),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const write = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, { method, path, body, headers: AUTH_HEADERS })
					const agentResponse = yield* write("POST", "/v1/agents", {
						name: "Agent",
						model: "gpt-4o-mini",
					})
					const agent = (yield* Effect.promise(() => agentResponse.json())) as { id: string }
					const envResponse = yield* write("POST", "/v1/environments", { name: "Env" })
					const env = (yield* Effect.promise(() => envResponse.json())) as { id: string }

					const create = (environmentId: string) =>
						sendRequest(fetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body: { agent: agent.id, environment_id: environmentId },
						})

					expect(
						(yield* write("POST", `/v1/agents/${agent.id}`, { version: 1, name: "Updated" }))
							.status,
					).toBe(200)
					const created = yield* create(env.id)
					expect(created.status).toBe(201)
					expect(yield* Effect.promise(() => created.json())).toMatchObject({
						agent: { id: agent.id, version: 2 },
					})
					expect((yield* write("POST", `/v1/environments/${env.id}/archive`)).status).toBe(200)
					expect((yield* create(env.id)).status).toBe(409)
					expect((yield* write("DELETE", `/v1/environments/${env.id}`)).status).toBe(200)
					expect((yield* create(env.id)).status).toBe(404)
					expect((yield* write("POST", `/v1/agents/${agent.id}/archive`)).status).toBe(200)
					const otherEnv = yield* write("POST", "/v1/environments", { name: "Active environment" })
					const active = (yield* Effect.promise(() => otherEnv.json())) as { id: string }
					expect((yield* create(active.id)).status).toBe(409)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps every turn after the last published reply out of the model's context, even one that never reached Pi", async () => {
		const contexts: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			expect(context.messages.filter(({ role }) => role === "system")).toMatchObject([
				{ content: WORKSPACE_PROMPT },
			])
			contexts.push(
				context.messages
					.filter(({ role }) => role !== "system")
					.map((m) =>
						typeof m.content === "string"
							? m.content
							: m.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
					)
					.join(" | "),
			)
			return makeAssistantReply(model, null, `Echo ${extractLastUserText(context)}`, 1, 1)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const provider = yield* Harness
					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Abandoned", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }
					const turn = (number: number, text: string, last_reply_turn: number, agent_version = 1) =>
						runSessionTurn(provider, {
							segment: 1,
							session_id: SessionId.make("sess_abandoned_context"),
							agent_id: agent.id,
							agent_version,
							environment_id: "env_1",
							resources: [],
							turn: number,
							input: [text],
							last_reply_turn,
						})
					yield* turn(1, "lost", 0)
					yield* Effect.flip(
						turn(2, "missing version", 0, 99).pipe(
							Effect.provideService(AgentVersionLookupTimeout, "10 millis"),
						),
					)
					yield* turn(3, "kept", 0)
					yield* turn(4, "next", 3)
					expect(contexts).toEqual(["lost", "kept", "kept | Echo kept | next"])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps an agent's fallback models and tool call limit on each version and refuses ones it could not run", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const call = (method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: res.status,
								body: (yield* Effect.promise(() => res.json())) as {
									readonly id: string
									readonly model: unknown
									readonly data: ReadonlyArray<unknown>
								},
							}
						})
					const fallbacks = [{ id: "gpt-4.1" }, { id: "claude-sonnet-5-5" }]
					const created = yield* call("POST", "/v1/agents", {
						name: "Backed up",
						model: { id: "gpt-4o-mini", fallbacks },
						max_tool_calls_per_turn: 3,
					})
					expect(created).toMatchObject({
						status: 201,
						body: { model: { id: "gpt-4o-mini", fallbacks } },
					})
					const path = `/v1/agents/${created.body.id}`
					expect((yield* call("POST", path, { model: "gpt-4.1-mini" })).body).toMatchObject({
						version: 2,
						model: { id: "gpt-4.1-mini", fallbacks },
						max_tool_calls_per_turn: 3,
					})
					const cleared = yield* call("POST", path, {
						model: { id: "gpt-4.1-mini", fallbacks: [] },
						max_tool_calls_per_turn: null,
					})
					expect(cleared.body).toMatchObject({ version: 3 })
					expect(cleared.body.model).toEqual({ id: "gpt-4.1-mini" })
					expect(cleared.body).not.toHaveProperty("max_tool_calls_per_turn")
					expect((yield* call("POST", path, { max_tool_calls_per_turn: 1001 })).status).toBe(400)
					expect((yield* call("GET", `${path}/versions`)).body.data).toContainEqual(
						expect.objectContaining({
							version: 1,
							max_tool_calls_per_turn: 3,
							model: { id: "gpt-4o-mini", fallbacks },
						}),
					)
					const refused = (ids: ReadonlyArray<string>) =>
						Effect.map(
							call("POST", path, {
								model: { id: "gpt-4o-mini", fallbacks: ids.map((id) => ({ id })) },
							}),
							({ status }) => status,
						)
					expect(yield* refused(["not-a-model"])).toBe(400)
					const keyless = yield* call("POST", path, {
						model: { id: "gpt-4o-mini", fallbacks: [{ id: "openrouter/claude-sonnet-5-5" }] },
					})
					expect(keyless).toMatchObject({
						status: 400,
						body: { error: { message: expect.stringContaining("no key for openrouter") } },
					})
					expect(yield* refused(["gpt-4.1", "gpt-4.1-mini", "gpt-4o", "claude-sonnet-5-5"])).toBe(
						400,
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps an agent's reasoning effort on each version and sends it with that version's turns", async () => {
		const { layer, closeAll, requests } = makePiDurableTestLayer(async (model, context) =>
			makeAssistantReply(model, null, `Echo ${extractLastUserText(context)}`, 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const provider = yield* Harness
					const json = (res: Response) => Effect.promise(() => res.json())
					const modelOf = (body: unknown) => (body as { model: unknown }).model
					const created = yield* json(
						yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/agents",
							headers: AUTH_HEADERS,
							body: { name: "Thinker", model: { id: "gpt-4o-mini", effort: "high" } },
						}),
					)
					const id = (created as { id: string }).id
					expect(modelOf(created)).toEqual({ id: "gpt-4o-mini", effort: "high" })
					const update = (body: unknown) =>
						Effect.flatMap(
							sendRequest(apiFetch, {
								method: "POST",
								path: `/v1/agents/${id}`,
								headers: AUTH_HEADERS,
								body,
							}),
							json,
						)
					const kept = yield* update({ model: "gpt-4o-mini", system: "Think." })
					expect(kept).toMatchObject({
						version: 2,
						model: { id: "gpt-4o-mini", effort: "high" },
					})
					const lowered = yield* update({ model: { id: "gpt-4o-mini", effort: "low" } })
					expect(lowered).toMatchObject({ version: 3, model: { id: "gpt-4o-mini", effort: "low" } })
					const cleared = yield* update({ model: { id: "gpt-4o-mini", effort: null } })
					expect(cleared).toMatchObject({ version: 4, model: { id: "gpt-4o-mini" } })
					expect(modelOf(cleared)).toEqual({ id: "gpt-4o-mini" })
					const read = yield* json(
						yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/agents/${id}`,
							headers: AUTH_HEADERS,
						}),
					)
					expect(modelOf(read)).toEqual({ id: "gpt-4o-mini" })
					const versions = (yield* json(
						yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/agents/${id}/versions`,
							headers: AUTH_HEADERS,
						}),
					)) as { data: ReadonlyArray<{ version: number; model: unknown }> }
					expect(
						versions.data
							.map(({ version, model }) => [version, model] as const)
							.toSorted(([a], [b]) => a - b),
					).toEqual([
						[1, { id: "gpt-4o-mini", effort: "high" }],
						[2, { id: "gpt-4o-mini", effort: "high" }],
						[3, { id: "gpt-4o-mini", effort: "low" }],
						[4, { id: "gpt-4o-mini" }],
					])
					for (const agent_version of [1, 3, 4]) {
						yield* runSessionTurn(provider, {
							segment: 1,
							session_id: SessionId.make(`sess_effort_${agent_version}`),
							agent_id: id,
							agent_version,
							environment_id: "env_1",
							resources: [],
							turn: 1,
							input: ["think"],
							last_reply_turn: 0,
						})
					}
					expect(requests.map((request) => request.effort)).toEqual(["high", "low", undefined])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("honors top-level agent_version with object agent refs", async () => {
		const seenContexts: Array<ReadonlyArray<{ readonly role: string; readonly text: string }>> = []

		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			seenContexts.push(
				context.messages
					.filter((m) => m.role === "user" || m.role === "assistant")
					.map((m) => ({
						role: m.role,
						text:
							typeof m.content === "string"
								? m.content
								: m.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
					})),
			)
			return makeAssistantReply(model, null, "Seeded reply", 10, 5)
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const provider = yield* Harness

					const v1Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Versioned", model: "gpt-4o-mini", system: "V1 prompt" },
					})
					const agentV1 = (yield* Effect.promise(() => v1Res.json())) as { id: string }

					yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agentV1.id}`,
						headers: AUTH_HEADERS,
						body: { system: "V2 prompt" },
					})
					const original = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${agentV1.id}?version=1`,
						headers: AUTH_HEADERS,
					})
					expect(original.status).toBe(200)
					expect(yield* Effect.promise(() => original.json())).toMatchObject({
						id: agentV1.id,
						version: 1,
						system: "V1 prompt",
					})
					const missingVersion = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${agentV1.id}?version=99`,
						headers: AUTH_HEADERS,
					})
					expect(missingVersion.status).toBe(404)

					const versions = (page?: string) =>
						sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/agents/${agentV1.id}/versions?limit=1${page === undefined ? "" : `&page=${encodeURIComponent(page)}`}`,
							headers: AUTH_HEADERS,
						})
					const headPage = yield* versions()
					expect(headPage.status).toBe(200)
					const latest = (yield* Effect.promise(() => headPage.json())) as {
						data: ReadonlyArray<{ version: number }>
						next_page: string
					}
					expect(latest.data.map(({ version }) => version)).toEqual([2])
					const earlierPage = yield* versions(latest.next_page)
					expect(earlierPage.status).toBe(200)
					expect(yield* Effect.promise(() => earlierPage.json())).toMatchObject({
						data: [{ version: 1, system: "V1 prompt" }],
						next_page: null,
					})
					expect((yield* versions("wrong-page")).status).toBe(400)

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const obsoleteFields = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: {
							agent: { type: "agent", id: agentV1.id, version: 1 },
							agent_version: 2,
							environment_id: env.id,
						},
					})
					expect(obsoleteFields.status).toBe(400)

					const pinnedRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: {
							agent: { type: "agent", id: agentV1.id, version: 1 },
							environment_id: env.id,
						},
					})
					expect(pinnedRes.status).toBe(201)
					const pinnedSession = (yield* Effect.promise(() => pinnedRes.json())) as {
						id: string
						agent: { id: string; version: number }
					}
					expect(pinnedSession.agent).toMatchObject({
						type: "agent",
						id: agentV1.id,
						version: 1,
						system: "V1 prompt",
					})

					const reply = yield* runSessionTurn(provider, {
						last_reply_turn: 0,
						segment: 1,
						session_id: SessionId.make("sess_pinned_version"),
						agent_id: agentV1.id,
						agent_version: 1,
						environment_id: env.id,
						resources: [],
						turn: 1,
						input: ["New question"],
					})
					expect(reply.text).toBe("Seeded reply")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}

		expect(seenContexts).toEqual([[{ role: "user", text: "New question" }]])
	})

	it("bounds agent version pages by bytes and resumes at the first omitted revision", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const versionListCalls: Array<{
						readonly agent_id: string
						readonly after_version?: number
					}> = []
					const observedTenants: typeof tenants = {
						...tenants,
						forTenant: (tenantId) => {
							const stub = tenants.forTenant(tenantId)
							return {
								...stub,
								listAgentVersionsV2: (options) =>
									Effect.sync(() => {
										versionListCalls.push({
											agent_id: options.agent_id,
											...(options.after_version === undefined
												? {}
												: { after_version: options.after_version }),
										})
									}).pipe(Effect.andThen(stub.listAgentVersionsV2(options))),
							}
						},
					}
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, observedTenants),
					)
					const decodeAgent = Schema.decodeUnknownEffect(Schema.toCodecJson(AgentResource))
					const decodeHistory = Schema.decodeUnknownEffect(
						Schema.toCodecJson(ListAgentVersionsResponse),
					)
					const utf8 = new TextEncoder()
					const bytesOf = (value: unknown) => utf8.encode(JSON.stringify(value)).byteLength
					const create = (name: string) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/agents",
							headers: AUTH_HEADERS,
							body: { name, model: "gpt-4o-mini", system: "Version 1" },
						})
					const created = yield* create("Historian")
					expect(created.status).toBe(201)
					const agent = yield* Effect.promise(() => created.json()).pipe(
						Effect.flatMap(decodeAgent),
					)
					const endpoint = `/v1/agents/${agent.id}`
					const update = (system: string) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: endpoint,
							headers: AUTH_HEADERS,
							body: { system },
						})
					const history = (limit: number, cursor?: string) => {
						const query = new URLSearchParams({ limit: String(limit) })
						if (cursor !== undefined) {
							query.set("page", cursor)
						}
						return sendRequest(apiFetch, {
							method: "GET",
							path: `${endpoint}/versions?${query}`,
							headers: AUTH_HEADERS,
						})
					}
					const readPage = (limit: number, cursor?: string) =>
						Effect.gen(function* () {
							const response = yield* history(limit, cursor)
							expect(response.status).toBe(200)
							return yield* Effect.promise(() => response.json()).pipe(
								Effect.flatMap(decodeHistory),
							)
						})
					const head = 40
					const boundaryVersion = 27
					const largeSystem = "界".repeat(MAX_AGENT_SYSTEM_LENGTH - 2)
					const systemFor = (version: number) => `${largeSystem}${version}`
					const larger = Array.from({ length: head - boundaryVersion }, (_, index) => {
						const version = head - index
						return { ...agent, version, system: systemFor(version) }
					})
					const boundaryLength =
						LIST_PAGE_BYTES -
						bytesOf([...larger, { ...agent, version: boundaryVersion, system: "" }])
					expect(boundaryLength).toBeGreaterThan(0)
					expect(boundaryLength).toBeLessThanOrEqual(MAX_AGENT_SYSTEM_LENGTH)
					for (let version = 2; version <= head; version++) {
						const system =
							version > boundaryVersion
								? systemFor(version)
								: version === boundaryVersion
									? "x".repeat(boundaryLength)
									: `Version ${version}`
						const response = yield* update(system)
						expect(response.status, `version ${version}`).toBe(200)
						yield* Effect.promise(() => response.arrayBuffer())
					}
					const control = yield* readPage(2)
					expect(control.data.map(({ version }) => version)).toEqual([40, 39])
					versionListCalls.length = 0
					const first = yield* readPage(50)
					const firstVersions = Array.from(
						{ length: head - boundaryVersion + 1 },
						(_, index) => head - index,
					)
					expect(bytesOf(first.data)).toBe(LIST_PAGE_BYTES)
					expect(first.data.map(({ version }) => version)).toEqual(firstVersions)
					expect(first.next_page).toBe(
						`page_${encodeURIComponent(agent.id)}:${boundaryVersion - 1}`,
					)
					expect(versionListCalls).toEqual([{ agent_id: agent.id, after_version: head + 1 }])
					const advanced = yield* update("A new head after the first page")
					expect(advanced.status).toBe(200)
					expect(yield* Effect.promise(() => advanced.json())).toMatchObject({ version: head + 1 })
					const seen = [...firstVersions]
					let cursor = first.next_page
					while (cursor !== null && seen.length <= head) {
						const page = yield* readPage(7, cursor)
						expect(bytesOf(page.data)).toBeLessThanOrEqual(LIST_PAGE_BYTES)
						expect(page.data.length).toBeGreaterThan(0)
						seen.push(...page.data.map(({ version }) => version))
						cursor = page.next_page
					}
					expect(seen).toEqual(Array.from({ length: head }, (_, index) => head - index))
					expect(cursor).toBeNull()
					const other = yield* create("Another agent")
					const foreign = yield* Effect.promise(() => other.json()).pipe(
						Effect.flatMap(decodeAgent),
					)
					versionListCalls.length = 0
					expect((yield* history(50, "not-a-cursor")).status).toBe(400)
					expect((yield* history(50, `page_${encodeURIComponent(foreign.id)}:1`)).status).toBe(400)
					expect(versionListCalls).toEqual([])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}, 30_000)

	it.effect("keeps a history page moving past an individually oversized item", () =>
		Effect.gen(function* () {
			const oversized = "x".repeat(LIST_PAGE_BYTES)
			const page = yield* hydratePage([2, 1], (version) =>
				Effect.succeed({ version, system: version === 2 ? oversized : "Earlier version" }),
			)
			expect(page.data.map(({ version }) => version)).toEqual([2])
			expect(page.firstOmitted).toBe(1)
		}),
	)

	it("persists agent and environment mutations with immediate read-after-write and version guards", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const tenants = yield* TenantClient
					const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)

					const createdAgent = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: {
							name: "Direct DO Agent",
							model: "gpt-4o-mini",
							system: "Keep this system prompt",
							replies_only: true,
						},
					})
					expect(createdAgent.status).toBe(201)
					const agentBody = (yield* Effect.promise(() => createdAgent.json())) as {
						id: string
						created_at: string
						updated_at: string
					}
					expect(agentBody).toMatchObject({
						type: "agent",
						name: "Direct DO Agent",
						version: 1,
						replies_only: true,
						archived_at: null,
					})
					expect(agentBody.updated_at).toBe(agentBody.created_at)

					const noOpRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agentBody.id}`,
						headers: AUTH_HEADERS,
						body: { version: 1, name: "Direct DO Agent" },
					})
					expect(noOpRes.status).toBe(200)
					expect(yield* Effect.promise(() => noOpRes.json())).toMatchObject({
						id: agentBody.id,
						version: 1,
						name: "Direct DO Agent",
					})

					const updatedAgent = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agentBody.id}`,
						headers: AUTH_HEADERS,
						body: { version: 1, name: "Renamed Direct Agent" },
					})
					expect(updatedAgent.status).toBe(200)
					expect(yield* Effect.promise(() => updatedAgent.json())).toMatchObject({
						version: 2,
						name: "Renamed Direct Agent",
						replies_only: true,
						system: "Keep this system prompt",
					})
					const agentState = yield* tenant.getAgentV2(agentBody.id)
					expect(agentState).toMatchObject({
						version: 2,
						name: "Renamed Direct Agent",
						model_id: "gpt-4o-mini",
						system: "Keep this system prompt",
					})

					const staleAgent = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agentBody.id}`,
						headers: AUTH_HEADERS,
						body: { version: 1, name: "Stale" },
					})
					expect(staleAgent.status).toBe(409)

					const createdEnv = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: {
							name: "Direct DO Env",
							description: "Preserve description",
						},
					})
					expect(createdEnv.status).toBe(201)
					const { id: envId } = (yield* Effect.promise(() => createdEnv.json())) as { id: string }

					const updatedEnv = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/environments/${envId}`,
						headers: AUTH_HEADERS,
						body: { version: 1, name: "Renamed Env" },
					})
					expect(updatedEnv.status).toBe(200)
					expect(yield* Effect.promise(() => updatedEnv.json())).toMatchObject({
						version: 2,
						name: "Renamed Env",
						description: "Preserve description",
					})
					const envState = yield* tenant.getEnvironmentV2(envId)
					expect(envState).toMatchObject({
						version: 2,
						name: "Renamed Env",
						description: "Preserve description",
					})

					const delRes = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `/v1/environments/${envId}`,
						headers: AUTH_HEADERS,
					})
					expect(delRes.status).toBe(200)
					expect(yield* Effect.promise(() => delRes.json())).toEqual({
						id: envId,
						type: "environment_deleted",
					})

					const getAfterDelete = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/environments/${envId}`,
						headers: AUTH_HEADERS,
					})
					expect(getAfterDelete.status).toBe(404)

					const updateAfterDelete = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/environments/${envId}`,
						headers: AUTH_HEADERS,
						body: { version: 2, name: "Too Late" },
					})
					expect(updateAfterDelete.status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("requires an agent reference in the session create contract", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler

					const spec = openApiDocument<{
						paths: Record<
							string,
							{
								post?: {
									requestBody?: {
										content?: {
											"application/json"?: {
												schema?: {
													required?: ReadonlyArray<string>
													properties?: { agent?: { description?: string } }
												}
											}
										}
									}
								}
							}
						>
					}>()
					const sessionBodySchema =
						spec.paths["/v1/sessions"]?.post?.requestBody?.content?.["application/json"]?.schema
					expect(sessionBodySchema?.required).toEqual(["agent"])
					expect(sessionBodySchema?.properties).not.toHaveProperty("agent_id")
					expect(sessionBodySchema?.properties).not.toHaveProperty("agent_version")

					const missingAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { environment_id: "env_only" },
					})
					expect(missingAgentRes.status).toBe(400)
					expect(yield* Effect.promise(() => missingAgentRes.json())).toMatchObject({
						type: "error",
						error: { type: "invalid_request_error" },
					})

					const obsoleteFields = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent_id: "agent_2", environment_id: "env_1" },
					})
					expect(obsoleteFields.status).toBe(400)
					expect(yield* Effect.promise(() => obsoleteFields.json())).toMatchObject({
						type: "error",
						error: {
							type: "invalid_request_error",
						},
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("decides partial environment updates in the domain and maps each refusal", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const limited = {
						type: "cloud",
						networking: {
							type: "limited",
							allow_mcp_servers: false,
							allow_package_managers: true,
							allowed_hosts: ["api.openai.com"],
						},
					}
					const unrestricted = { type: "cloud", networking: { type: "unrestricted" } }
					const update = (id: string, body: unknown) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/environments/${id}`,
							headers: AUTH_HEADERS,
							body,
						})
					const errorOf = (res: Response) =>
						Effect.map(
							Effect.promise(() => res.json()),
							(body) => (body as { error: { type: string; message: string } }).error,
						)

					const createRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Sandbox", description: "First draft", config: limited },
					})
					expect(createRes.status).toBe(201)
					const env = (yield* Effect.promise(() => createRes.json())) as { id: string }

					const steps = [
						[{ name: "Renamed" }, { name: "Renamed", description: "First draft", config: limited }],
						[
							{ description: "Second draft" },
							{ name: "Renamed", description: "Second draft", config: limited },
						],
						[
							{ config: unrestricted },
							{ name: "Renamed", description: "Second draft", config: unrestricted },
						],
						[{ description: null }, { name: "Renamed", description: null, config: unrestricted }],
						[
							{ name: "Locked Down", config: limited },
							{ name: "Locked Down", description: null, config: limited },
						],
					] as const
					for (const [index, [fields, expected]] of steps.entries()) {
						const res = yield* update(env.id, { version: index + 1, ...fields })
						expect(res.status).toBe(200)
						expect(yield* Effect.promise(() => res.json())).toMatchObject({
							id: env.id,
							version: index + 2,
							archived_at: null,
							...expected,
						})
					}

					const same = yield* update(env.id, { version: 6 })
					expect(same.status).toBe(200)
					expect(yield* Effect.promise(() => same.json())).toMatchObject({ version: 6 })

					const missing = yield* update("env_never_created", { version: 1, name: "Missing" })
					expect(missing.status).toBe(404)
					expect(yield* errorOf(missing)).toEqual({
						type: "not_found_error",
						message: "Environment does not exist.",
						code: "resource_not_found",
						resource_id: "env_never_created",
					})

					const stale = yield* update(env.id, { version: 1, name: "Stale" })
					expect(stale.status).toBe(409)
					expect((yield* errorOf(stale)).message).toBe(
						"Environment version does not match. The current version is 6; read the environment and send that version.",
					)

					const unversioned = yield* update(env.id, { name: "Locked Down", description: "Last" })
					expect(unversioned.status).toBe(200)
					expect(yield* Effect.promise(() => unversioned.json())).toMatchObject({
						version: 7,
						name: "Locked Down",
						config: limited,
					})

					const envPath = `/v1/environments/${env.id}`
					const archive = envPath + "/archive"
					for (const [query, body] of [
						["", { version: 1 }],
						["", {}],
						["?version=7", { version: 1 }],
					] as const) {
						const misplaced = yield* sendRequest(apiFetch, {
							method: "POST",
							path: archive + query,
							headers: AUTH_HEADERS,
							body,
						})
						expect(misplaced.status).toBe(400)
						expect((yield* errorOf(misplaced)).message).toContain("version in the query")
					}
					const unreadable = yield* sendRequest(apiFetch, {
						method: "POST",
						path: archive,
						headers: AUTH_HEADERS,
						rawBody: new ReadableStream<Uint8Array>({
							start(controller) {
								controller.error(new Error("interrupted"))
							},
						}),
					})
					expect(unreadable.status).toBe(400)
					expect((yield* errorOf(unreadable)).message).toContain("could not be read")
					const live = yield* sendRequest(apiFetch, {
						method: "GET",
						path: envPath,
						headers: AUTH_HEADERS,
					})
					expect(yield* Effect.promise(() => live.json())).toMatchObject({
						version: 7,
						archived_at: null,
					})
					expect(
						(yield* sendRequest(apiFetch, {
							method: "POST",
							path: archive + "?version=1",
							headers: AUTH_HEADERS,
						})).status,
					).toBe(409)

					const archiveRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/environments/${env.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archiveRes.status).toBe(200)
					const archived = yield* update(env.id, { version: 7, name: "After Archive" })
					expect(archived.status).toBe(409)
					expect((yield* errorOf(archived)).message).toBe(
						"Environment is archived and cannot be modified.",
					)

					const getRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/environments/${env.id}`,
						headers: AUTH_HEADERS,
					})
					expect(yield* Effect.promise(() => getRes.json())).toMatchObject({
						version: 7,
						name: "Locked Down",
						description: "Last",
						config: limited,
					})

					const deleteRes = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `/v1/environments/${env.id}`,
						headers: AUTH_HEADERS,
					})
					expect(deleteRes.status).toBe(200)
					expect((yield* update(env.id, { version: 7, name: "After Delete" })).status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("decides partial agent updates in the domain and maps each refusal", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const update = (id: string, body: unknown) =>
						sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/agents/${id}`,
							headers: AUTH_HEADERS,
							body,
						})
					const errorOf = (res: Response) =>
						Effect.map(
							Effect.promise(() => res.json()),
							(body) => (body as { error: { type: string; message: string } }).error,
						)

					const createRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: {
							name: "Planner",
							model: "gpt-4o-mini",
							system: "Plan.",
							description: "Plans work",
						},
					})
					expect(createRes.status).toBe(201)
					const agent = (yield* Effect.promise(() => createRes.json())) as { id: string }

					const mini = { id: "gpt-4o-mini" }
					const full = { id: "gpt-4o" }
					const steps = [
						[
							{ name: "Planner II" },
							{ name: "Planner II", model: mini, system: "Plan.", description: "Plans work" },
						],
						[
							{ model: "gpt-4o" },
							{ name: "Planner II", model: full, system: "Plan.", description: "Plans work" },
						],
						[
							{ system: "Plan well." },
							{ name: "Planner II", model: full, system: "Plan well.", description: "Plans work" },
						],
						[
							{ description: "Plans all" },
							{ name: "Planner II", model: full, system: "Plan well.", description: "Plans all" },
						],
						[
							{ system: null },
							{ name: "Planner II", model: full, system: null, description: "Plans all" },
						],
						[
							{ description: null },
							{ name: "Planner II", model: full, system: null, description: null },
						],
						[
							{ name: "Planner III", model: mini, system: "" },
							{ name: "Planner III", model: mini, system: "", description: null },
						],
					] as const
					for (const [index, [fields, expected]] of steps.entries()) {
						const res = yield* update(agent.id, { version: index + 1, ...fields })
						expect(res.status).toBe(200)
						expect(yield* Effect.promise(() => res.json())).toMatchObject({
							id: agent.id,
							version: index + 2,
							archived_at: null,
							...expected,
						})
					}

					const head = { name: "Planner III", model: mini, system: "", description: null }
					for (const fields of [{}, { name: "Planner III" }, { model: mini, description: null }]) {
						const res = yield* update(agent.id, { version: 8, ...fields })
						expect(res.status).toBe(200)
						expect(yield* Effect.promise(() => res.json())).toMatchObject({
							id: agent.id,
							version: 8,
							...head,
						})
					}

					const unsupported = yield* update(agent.id, { version: 8, model: "not-a-model" })
					expect(unsupported.status).toBe(400)
					expect((yield* errorOf(unsupported)).message).toBe(
						'Unsupported model "not-a-model". GET /v1/models lists the models you can use.',
					)

					const oversizedModel = yield* update(agent.id, {
						version: 8,
						model: `openai/${"a".repeat(MAX_MODEL_ID_LENGTH)}`,
					})
					expect(oversizedModel.status).toBe(400)
					expect((yield* errorOf(oversizedModel)).message).toBe(
						`Model id must be at most ${MAX_MODEL_ID_LENGTH} characters.`,
					)

					const missing = yield* update("agent_never_created", { version: 1, name: "Missing" })
					expect(missing.status).toBe(404)
					expect(yield* errorOf(missing)).toEqual({
						type: "not_found_error",
						message: "Agent agent_never_created does not exist.",
						code: "resource_not_found",
						resource_id: "agent_never_created",
					})

					const stale = yield* update(agent.id, { version: 1, name: "Stale" })
					expect(stale.status).toBe(409)
					expect((yield* errorOf(stale)).message).toBe(
						"Agent version does not match. The current version is 8; read the agent and send that version.",
					)

					const archive = `/v1/agents/${agent.id}/archive`
					const misplaced = yield* sendRequest(apiFetch, {
						method: "POST",
						path: archive,
						headers: AUTH_HEADERS,
						body: { version: 1 },
					})
					expect(misplaced.status).toBe(400)
					expect((yield* errorOf(misplaced)).message).toContain("query")
					const staleArchive = yield* sendRequest(apiFetch, {
						method: "POST",
						path: archive + "?version=1",
						headers: AUTH_HEADERS,
					})
					expect(staleArchive.status).toBe(409)
					const archiveRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: archive + "?version=8",
						headers: AUTH_HEADERS,
					})
					expect(archiveRes.status).toBe(200)
					const archived = yield* update(agent.id, { version: 8, name: "After Archive" })
					expect(archived.status).toBe(409)
					expect((yield* errorOf(archived)).message).toBe(
						"Agent is archived and cannot be modified.",
					)

					const getRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/agents/${agent.id}`,
						headers: AUTH_HEADERS,
					})
					expect(yield* Effect.promise(() => getRes.json())).toMatchObject({ version: 8, ...head })
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("runs turns whatever allowed_hosts says and keeps a session running after its environment is archived or deleted", async () => {
		const calledProviders: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			calledProviders.push(model.provider)
			return makeAssistantReply(
				model,
				null,
				`ok:${model.provider}:${extractLastUserText(context)}`,
				4,
				2,
			)
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const write = (method: string, path: string, body?: unknown) =>
						sendRequest(apiFetch, { method, path, body, headers: AUTH_HEADERS })

					const agentRes = yield* write("POST", "/v1/agents", {
						name: "Anthropic Agent",
						model: "anthropic/claude-sonnet-4-5",
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const envRes = yield* write("POST", "/v1/environments", {
						name: "OpenAI-Only Sandbox",
						config: {
							type: "cloud",
							networking: {
								type: "limited",
								allow_mcp_servers: false,
								allow_package_managers: false,
								allowed_hosts: ["api.openai.com"],
							},
						},
					})
					expect(envRes.status).toBe(201)
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const sessRes = yield* write("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: env.id,
					})
					expect(sessRes.status).toBe(201)
					const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

					yield* sendAndSettle(apiFetch, session.id, ["while limited"], 1)
					expect(calledProviders).toEqual(["anthropic"])

					expect((yield* write("POST", `/v1/environments/${env.id}/archive`)).status).toBe(200)
					yield* sendAndSettle(apiFetch, session.id, ["after archive"], 2)
					expect(calledProviders).toEqual(["anthropic", "anthropic"])

					expect((yield* write("DELETE", `/v1/environments/${env.id}`)).status).toBe(200)
					yield* sendAndSettle(apiFetch, session.id, ["after delete"], 3)
					expect(calledProviders).toEqual(["anthropic", "anthropic", "anthropic"])

					const sessionRes = yield* write("GET", `/v1/sessions/${session.id}`)
					expect(yield* Effect.promise(() => sessionRes.json())).toMatchObject({
						status: "idle",
						turn: 3,
					})
					const eventsRes = yield* write("GET", `/v1/sessions/${session.id}/events`)
					const events = (yield* Effect.promise(() => eventsRes.json())) as {
						data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text?: string }> }>
					}
					expect(events.data.filter((e) => e.type === "session.error")).toHaveLength(0)
					expect(
						events.data.filter((e) => e.type === "agent.message").map((e) => e.content?.[0]?.text),
					).toEqual([
						"ok:anthropic:while limited",
						"ok:anthropic:after archive",
						"ok:anthropic:after delete",
					])

					const refused = yield* write("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: env.id,
					})
					expect(refused.status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("recovers a saved reply after the final runTurn attempt loses its RPC receipt", async () => {
		let modelCalls = 0
		let runTurnCalls = 0
		let recoverTurnCalls = 0
		const models = makeScriptedPiModels(async (model, context) => {
			modelCalls += 1
			return makeAssistantReply(model, null, `FinalReply: ${extractLastUserText(context)}`, 7, 5)
		})
		const backends = new Map<string, ReturnType<typeof createInMemoryPiDurableBackend>>()
		const backendFor = (name: string) => {
			let existing = backends.get(name)
			if (existing === undefined) {
				existing = createInMemoryPiDurableBackend(models)
				backends.set(name, existing)
			}
			return existing
		}

		const executorLayer = makeTurnExecutorLayer({
			recoverTurn: (name, operationId) =>
				Effect.gen(function* () {
					recoverTurnCalls += 1
					const backend = yield* Effect.promise(() => backendFor(name))
					return yield* recoverPiDurableTurn(backend, operationId)
				}),
			runTurn: (name, request) =>
				Effect.gen(function* () {
					runTurnCalls += 1
					const backend = yield* Effect.promise(() => backendFor(name))
					yield* runPiDurableTurn(backend, request)
					return yield* new HarnessCallFailed({ cause: "final RPC receipt lost" })
				}),
			steerTurn: () => Effect.succeed("idle" as const),
			abortTurn: (name, operationId) =>
				Effect.flatMap(
					Effect.promise(() => backendFor(name)),
					(backend) => Effect.asVoid(backend.abort(operationId)),
				),
		})

		const layer = makeDirectDoLayer(executorLayer, {
			attempts: 1,
			baseDelay: "5 millis",
			interruptTimeout: "5 seconds",
			settleMargin: "5 seconds",
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Final Recovery Agent", model: "gpt-4o-mini" },
					})
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Default Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const sessRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, environment_id: env.id },
					})
					const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

					yield* sendAndSettle(apiFetch, session.id, ["save me"], 1)

					expect(runTurnCalls).toBe(1)
					expect(recoverTurnCalls).toBe(1)
					expect(modelCalls).toBe(1)

					const eventsRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events`,
						headers: AUTH_HEADERS,
					})
					const events = (yield* Effect.promise(() => eventsRes.json())) as {
						data: ReadonlyArray<{
							type: string
							content?: ReadonlyArray<{ text?: string }>
						}>
					}
					expect(events.data.filter((e) => e.type === "session.error")).toHaveLength(0)
					expect(
						events.data.filter((e) => e.type === "agent.message").map((e) => e.content?.[0]?.text),
					).toEqual(["FinalReply: save me"])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			for (const b of backends.values()) {
				await (await b).close()
			}
		}
	})

	it("retries a failed call whatever happened to the environment during backoff, without running an admitted turn twice", async () => {
		const runRetryCase = async (mode: "unadmitted-tighten" | "unadmitted-delete" | "admitted") => {
			let modelCalls = 0
			let runTurnCalls = 0
			let recoverTurnCalls = 0
			const models = makeScriptedPiModels(async (model, context) => {
				modelCalls += 1
				return makeAssistantReply(model, null, `Echo: ${extractLastUserText(context)}`, 5, 3)
			})
			const backends = new Map<string, ReturnType<typeof createInMemoryPiDurableBackend>>()
			const backendFor = (name: string) => {
				let existing = backends.get(name)
				if (existing === undefined) {
					existing = createInMemoryPiDurableBackend(models)
					backends.set(name, existing)
				}
				return existing
			}

			let envIdToMutate: EnvironmentId | null = null
			let mutateDuringBackoff: (() => Effect.Effect<void>) | null = null

			const executorLayer = makeTurnExecutorLayer({
				recoverTurn: (name, operationId) =>
					Effect.gen(function* () {
						recoverTurnCalls += 1
						const backend = yield* Effect.promise(() => backendFor(name))
						return yield* recoverPiDurableTurn(backend, operationId)
					}),
				runTurn: (name, request) =>
					Effect.gen(function* () {
						runTurnCalls += 1
						const backend = yield* Effect.promise(() => backendFor(name))
						if (runTurnCalls === 1) {
							if (mode === "admitted") {
								yield* runPiDurableTurn(backend, request)
							}
							if (mutateDuringBackoff !== null) {
								const mutate = mutateDuringBackoff
								mutateDuringBackoff = null
								yield* mutate()
							}
							return yield* new HarnessCallFailed({ cause: "simulated RPC drop" })
						}
						return yield* runPiDurableTurn(backend, request)
					}),
				steerTurn: () => Effect.succeed("idle" as const),
				abortTurn: (name, operationId) =>
					Effect.flatMap(
						Effect.promise(() => backendFor(name)),
						(backend) => Effect.asVoid(backend.abort(operationId)),
					),
			})

			const layer = makeDirectDoLayer(executorLayer, {
				attempts: 3,
				baseDelay: "5 millis",
				interruptTimeout: "5 seconds",
				settleMargin: "5 seconds",
			})

			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const tenants = yield* TenantClient
						const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)

						const agentRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/agents",
							headers: AUTH_HEADERS,
							body: { name: "OpenAI Agent", model: "gpt-4o-mini" },
						})
						const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

						const envRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/environments",
							headers: AUTH_HEADERS,
							body: { name: "Unrestricted Initially" },
						})
						const env = (yield* Effect.promise(() => envRes.json())) as { id: string }
						envIdToMutate = EnvironmentId.make(env.id)

						const sessRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body: { agent: agent.id, environment_id: env.id },
						})
						const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }

						const targetId = envIdToMutate
						const triggerMutation = () =>
							mode === "unadmitted-delete"
								? Effect.asVoid(tenant.deleteEnvironmentV2(targetId))
								: Effect.asVoid(
										tenant.updateEnvironmentV2({
											id: targetId,
											expected_version: 1,
											name: "Mutated During Retry Backoff",
											description: null,
											config_json: JSON.stringify({
												type: "cloud",
												networking: {
													type: "limited",
													allow_mcp_servers: false,
													allow_package_managers: false,
													allowed_hosts: ["api.anthropic.com"],
												},
											}),
										}),
									)

						mutateDuringBackoff = triggerMutation

						const sendRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
							body: {
								events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }],
							},
						})
						expect(sendRes.status).toBe(200)

						let settled = false
						for (let attempt = 0; attempt < 400; attempt++) {
							const res = yield* sendRequest(apiFetch, {
								method: "GET",
								path: `/v1/sessions/${session.id}`,
								headers: AUTH_HEADERS,
							})
							const current = (yield* Effect.promise(() => res.json())) as {
								status: string
								turn: number
							}
							if (current.status === "idle" && current.turn === 1) {
								settled = true
								break
							}
							yield* Effect.sleep("5 millis")
						}
						expect(settled).toBe(true)

						expect(recoverTurnCalls).toBe(0)
						expect(runTurnCalls).toBe(2)

						const eventsRes = yield* sendRequest(apiFetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}/events`,
							headers: AUTH_HEADERS,
						})
						const events = (yield* Effect.promise(() => eventsRes.json())) as {
							data: ReadonlyArray<{
								type: string
								error?: { type: string }
								content?: ReadonlyArray<{ text?: string }>
							}>
						}
						expect(modelCalls).toBe(1)
						expect(
							events.data.filter((e) => e.type === "session.error").map((e) => e.error?.type),
						).toEqual([])
						expect(
							events.data
								.filter((e) => e.type === "agent.message")
								.map((e) => e.content?.[0]?.text),
						).toEqual(["Echo: hello"])
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				for (const b of backends.values()) {
					await (await b).close()
				}
			}
		}

		await runRetryCase("unadmitted-tighten")
		await runRetryCase("unadmitted-delete")
		await runRetryCase("admitted")
	})

	it("enforces Idempotency-Key deduplication and payload conflict checks on agent and environment creates", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const realTenants = yield* TenantClient
					const defaultTenant = realTenants.forTenant(DEFAULT_WORKSPACE_ID)

					const sentAgentIds: Array<string> = []
					const sentEnvironmentIds: Array<string> = []
					let dropNextAgentReceipt = false
					let failNextAgentBeforeCommit = false
					let dropNextEnvReceipt = false

					const wrapStub = (stub: TenantStub): TenantStub => ({
						...stub,
						createAgentV2: (input) =>
							Effect.suspend(() => {
								if (failNextAgentBeforeCommit) {
									failNextAgentBeforeCommit = false
									return Effect.die(new Error("failed before commit"))
								}
								sentAgentIds.push(input.id)
								const call = stub.createAgentV2(input)
								if (dropNextAgentReceipt) {
									dropNextAgentReceipt = false
									return call.pipe(Effect.andThen(Effect.die(new Error("receipt lost"))))
								}
								return call
							}),
						createEnvironmentV2: (input) =>
							Effect.suspend(() => {
								sentEnvironmentIds.push(input.id)
								const call = stub.createEnvironmentV2(input)
								if (dropNextEnvReceipt) {
									dropNextEnvReceipt = false
									return call.pipe(Effect.andThen(Effect.die(new Error("receipt lost"))))
								}
								return call
							}),
					})
					const wrappedTenants: typeof realTenants = {
						...realTenants,
						forTenant: (tenantId) => wrapStub(realTenants.forTenant(tenantId)),
					}

					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, wrappedTenants),
					)

					const spec = openApiDocument<{
						paths: Record<
							string,
							{
								post?: {
									parameters?: ReadonlyArray<{
										readonly name: string
										readonly in: string
										readonly required?: boolean
									}>
								}
							}
						>
					}>()
					const eventsIdempotencyParam = spec.paths[
						"/v1/sessions/{session_id}/events"
					]?.post?.parameters?.find((p) => p.name === "idempotency-key" && p.in === "header")
					expect(eventsIdempotencyParam).toBeDefined()
					for (const path of ["/v1/agents", "/v1/environments", "/v1/sessions"]) {
						const param = spec.paths[path]?.post?.parameters?.find(
							(p) => p.name === "idempotency-key" && p.in === "header",
						)
						expect(param).toEqual(eventsIdempotencyParam)
					}

					const badKeyRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "   " },
						body: { name: "Bad Key", model: "gpt-4o-mini" },
					})
					expect(badKeyRes.status).toBe(400)
					expect(sentAgentIds).toHaveLength(0)

					const badModelRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: { name: "Bad Model", model: "unsupported/model" },
					})
					expect(badModelRes.status).toBe(400)
					expect(sentAgentIds).toHaveLength(0)

					const agentPayload = {
						name: "Idempotent Agent",
						model: "gpt-4o-mini",
						system: "Stay deterministic.",
					}
					dropNextAgentReceipt = true
					const lostAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: agentPayload,
					})
					expect(lostAgentRes.status).toBe(500)

					const retryAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: agentPayload,
					})
					expect(retryAgentRes.status).toBe(201)
					const agent1 = (yield* Effect.promise(() => retryAgentRes.json())) as {
						id: string
						version: number
						created_at: string
					}
					expect(agent1.id).toMatch(/^agent_/)
					expect(agent1.version).toBe(1)

					const repeatAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: agentPayload,
					})
					expect(repeatAgentRes.status).toBe(201)
					const agent1Repeat = (yield* Effect.promise(() => repeatAgentRes.json())) as {
						id: string
						version: number
						created_at: string
					}
					expect(agent1Repeat.id).toBe(agent1.id)
					expect(agent1Repeat.version).toBe(1)
					expect(agent1Repeat.created_at).toBe(agent1.created_at)
					expect(new Set(sentAgentIds)).toEqual(new Set([agent1.id]))
					expect((yield* defaultTenant.getAgentV2(agent1.id))?.version).toBe(1)

					const updatedAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agent1.id}`,
						headers: AUTH_HEADERS,
						body: { version: 1, name: "Idempotent Agent v2" },
					})
					expect(updatedAgentRes.status).toBe(200)

					const archiveAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${agent1.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archiveAgentRes.status).toBe(200)

					const retryAfterUpdateRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: agentPayload,
					})
					expect(retryAfterUpdateRes.status).toBe(201)
					expect(yield* Effect.promise(() => retryAfterUpdateRes.json())).toEqual(agent1)
					expect(new Set(sentAgentIds)).toEqual(new Set([agent1.id]))

					failNextAgentBeforeCommit = true
					const uncommittedAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-uncommitted" },
						body: agentPayload,
					})
					expect(uncommittedAgentRes.status).toBe(500)

					const { fetch: retiredCatalogFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(TenantClient, wrappedTenants),
						Effect.provideService(IsSupportedAgentModel, (modelId) => modelId !== "gpt-4o-mini"),
					)

					const retryAfterCatalogRemovalRes = yield* sendRequest(retiredCatalogFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: agentPayload,
					})
					expect(retryAfterCatalogRemovalRes.status).toBe(201)
					expect(yield* Effect.promise(() => retryAfterCatalogRemovalRes.json())).toEqual(agent1)
					expect(new Set(sentAgentIds)).toEqual(new Set([agent1.id]))

					const retiredConflictRes = yield* sendRequest(retiredCatalogFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: { ...agentPayload, name: "Mismatched Retired" },
					})
					expect(retiredConflictRes.status).toBe(409)

					const uncommittedRetiredRes = yield* sendRequest(retiredCatalogFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-uncommitted" },
						body: agentPayload,
					})
					expect(uncommittedRetiredRes.status).toBe(400)

					const newRetiredKeyedRes = yield* sendRequest(retiredCatalogFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-retired-new" },
						body: agentPayload,
					})
					expect(newRetiredKeyedRes.status).toBe(400)

					const newRetiredUnkeyedRes = yield* sendRequest(retiredCatalogFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: agentPayload,
					})
					expect(newRetiredUnkeyedRes.status).toBe(400)
					expect(new Set(sentAgentIds)).toEqual(new Set([agent1.id]))

					const recoveredRetiredKeyRes = yield* sendRequest(retiredCatalogFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-retired-new" },
						body: { ...agentPayload, model: "gpt-4o" },
					})
					expect(recoveredRetiredKeyRes.status).toBe(201)

					const agentBeforeConflict = yield* defaultTenant.getAgentV2(agent1.id)
					const conflictAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: { ...agentPayload, name: "Different Agent Name" },
					})
					expect(conflictAgentRes.status).toBe(409)
					expect(yield* Effect.promise(() => conflictAgentRes.json())).toMatchObject({
						type: "error",
						error: {
							type: "conflict_error",
							message: "Idempotency-Key was already used for a different request.",
						},
					})
					expect(yield* defaultTenant.getAgentV2(agent1.id)).toEqual(agentBeforeConflict)

					const unkeyedAgent1Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: agentPayload,
					})
					const unkeyedAgent2Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: agentPayload,
					})
					expect(unkeyedAgent1Res.status).toBe(201)
					expect(unkeyedAgent2Res.status).toBe(201)
					const unkeyedAgent1 = (yield* Effect.promise(() => unkeyedAgent1Res.json())) as {
						id: string
					}
					const unkeyedAgent2 = (yield* Effect.promise(() => unkeyedAgent2Res.json())) as {
						id: string
					}
					expect(unkeyedAgent1.id).not.toBe(unkeyedAgent2.id)
					expect(unkeyedAgent1.id).not.toBe(agent1.id)

					const envPayload = {
						name: "Idempotent Env",
						description: "Scoped env",
						config: {
							type: "cloud",
							networking: {
								type: "limited",
								allow_mcp_servers: false,
								allow_package_managers: true,
								allowed_hosts: ["api.openai.com"],
							},
						},
					}
					dropNextEnvReceipt = true
					const lostEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: envPayload,
					})
					expect(lostEnvRes.status).toBe(500)

					const retryEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: {
							name: "Idempotent Env",
							description: "Scoped env",
							config: {
								networking: {
									allowed_hosts: ["api.openai.com"],
									allow_package_managers: true,
									allow_mcp_servers: false,
									type: "limited",
								},
								type: "cloud",
							},
						},
					})
					expect(retryEnvRes.status).toBe(201)
					const env1 = (yield* Effect.promise(() => retryEnvRes.json())) as {
						id: string
						version: number
						created_at: string
					}
					expect(env1.id).toMatch(/^env_/)
					expect(env1.version).toBe(1)

					const repeatEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: envPayload,
					})
					expect(repeatEnvRes.status).toBe(201)
					expect(yield* Effect.promise(() => repeatEnvRes.json())).toEqual(env1)
					expect(new Set(sentEnvironmentIds)).toEqual(new Set([env1.id]))
					expect((yield* defaultTenant.getEnvironmentV2(env1.id))?.version).toBe(1)

					const updatedEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/environments/${env1.id}`,
						headers: AUTH_HEADERS,
						body: { version: 1, name: "Mutated Env v2" },
					})
					expect(updatedEnvRes.status).toBe(200)

					const archiveEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/environments/${env1.id}/archive`,
						headers: AUTH_HEADERS,
					})
					expect(archiveEnvRes.status).toBe(200)

					const deleteEnvRes = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `/v1/environments/${env1.id}`,
						headers: AUTH_HEADERS,
					})
					expect(deleteEnvRes.status).toBe(200)

					const getDeletedEnvRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/environments/${env1.id}`,
						headers: AUTH_HEADERS,
					})
					expect(getDeletedEnvRes.status).toBe(404)

					const retryAfterDeleteEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: envPayload,
					})
					expect(retryAfterDeleteEnvRes.status).toBe(201)
					expect(yield* Effect.promise(() => retryAfterDeleteEnvRes.json())).toEqual(env1)
					expect(new Set(sentEnvironmentIds)).toEqual(new Set([env1.id]))

					const stillDeletedEnvRes = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `/v1/environments/${env1.id}`,
						headers: AUTH_HEADERS,
					})
					expect(stillDeletedEnvRes.status).toBe(404)

					const envBeforeConflict = yield* defaultTenant.getEnvironmentV2(env1.id)
					const conflictEnvRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: { ...AUTH_HEADERS, "idempotency-key": "agent-key-1" },
						body: { ...envPayload, name: "Different Env Name" },
					})
					expect(conflictEnvRes.status).toBe(409)
					expect(yield* Effect.promise(() => conflictEnvRes.json())).toMatchObject({
						type: "error",
						error: {
							type: "conflict_error",
							message: "Idempotency-Key was already used for a different request.",
						},
					})
					expect(yield* defaultTenant.getEnvironmentV2(env1.id)).toEqual(envBeforeConflict)

					const unkeyedEnv1Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: envPayload,
					})
					const unkeyedEnv2Res = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: envPayload,
					})
					expect(unkeyedEnv1Res.status).toBe(201)
					expect(unkeyedEnv2Res.status).toBe(201)
					const unkeyedEnv1 = (yield* Effect.promise(() => unkeyedEnv1Res.json())) as {
						id: string
					}
					const unkeyedEnv2 = (yield* Effect.promise(() => unkeyedEnv2Res.json())) as {
						id: string
					}
					expect(unkeyedEnv1.id).not.toBe(unkeyedEnv2.id)
					expect(unkeyedEnv1.id).not.toBe(env1.id)

					const generatedClient = yield* makeApiTestClient(apiFetch)
					const clientAgent = yield* generatedClient.agents.create({
						headers: {},
						payload: { name: "Generated Client Agent", model: "gpt-4o-mini" },
					})
					expect(clientAgent.id).toMatch(/^agent_/)
					const directRawClient = yield* HttpApiClient.makeWith(CheckfuApi, {
						baseUrl: "http://localhost",
						httpClient: makeApiTestHttpClient(apiFetch),
					})
					const clientAgentUnkeyed2 = yield* directRawClient.agents.create({
						headers: {},
						payload: { name: "Generated Client Agent", model: "gpt-4o-mini" },
					})
					expect(clientAgentUnkeyed2.id).not.toBe(clientAgent.id)

					const clientEnv = yield* directRawClient.environments.create({
						headers: {},
						payload: { name: "Generated Client Env" },
					})
					expect(clientEnv.id).toMatch(/^env_/)
					const clientSession = yield* directRawClient.sessions.create({
						headers: {},
						payload: { agent: clientAgent.id, environment_id: clientEnv.id },
					})
					expect(clientSession.id).toMatch(/^sess_/)

					const agentCountBeforeClientKey = new Set(sentAgentIds).size
					dropNextAgentReceipt = true
					const lostClientAgent = yield* generatedClient.agents
						.create({
							headers: { "idempotency-key": "client-agent-key-1" },
							payload: { name: "Client Keyed Agent", model: "gpt-4o-mini" },
						})
						.pipe(Effect.flip)
					expect(lostClientAgent).toMatchObject({
						type: "error",
						error: { type: "internal_error" },
					})
					const [clientKeyedAgent1, clientKeyedAgentRes] = yield* generatedClient.agents.create({
						headers: { "idempotency-key": "client-agent-key-1" },
						payload: { name: "Client Keyed Agent", model: "gpt-4o-mini" },
						responseMode: "decoded-and-response",
					})
					expect(clientKeyedAgentRes.status).toBe(201)
					const clientKeyedAgent2 = yield* generatedClient.agents.create({
						headers: { "idempotency-key": "client-agent-key-1" },
						payload: { name: "Client Keyed Agent", model: "gpt-4o-mini" },
					})
					expect(clientKeyedAgent2).toEqual(clientKeyedAgent1)
					expect(new Set(sentAgentIds).size).toBe(agentCountBeforeClientKey + 1)
					const clientKeyedAgentConflict = yield* generatedClient.agents
						.create({
							headers: { "idempotency-key": "client-agent-key-1" },
							payload: { name: "Different Client Keyed Agent", model: "gpt-4o-mini" },
						})
						.pipe(Effect.flip)
					expect(clientKeyedAgentConflict).toMatchObject({
						type: "error",
						error: { type: "conflict_error" },
					})

					const agentSendsBeforeBadClientKey = sentAgentIds.length
					const invalidClientKey = yield* generatedClient.agents
						.create({
							headers: { "idempotency-key": "  bad  " },
							payload: { name: "Invalid Client Key Agent", model: "gpt-4o-mini" },
						})
						.pipe(Effect.flip)
					expect(invalidClientKey).toMatchObject({ _tag: "SchemaError" })
					const invalidResponseOnlyKey = yield* generatedClient.agents
						.create({
							payload: { name: "Invalid Response-Only Key Agent", model: "gpt-4o-mini" },
							headers: { "idempotency-key": "  bad  " },
							responseMode: "response-only",
						})
						.pipe(Effect.flip)
					expect(invalidResponseOnlyKey).toMatchObject({ _tag: "SchemaError" })
					expect(sentAgentIds).toHaveLength(agentSendsBeforeBadClientKey)

					const envCountBeforeClientKey = new Set(sentEnvironmentIds).size
					dropNextEnvReceipt = true
					const lostClientEnv = yield* generatedClient.environments
						.create({
							headers: { "idempotency-key": "client-env-key-1" },
							payload: { name: "Client Keyed Env" },
						})
						.pipe(Effect.flip)
					expect(lostClientEnv).toMatchObject({
						type: "error",
						error: { type: "internal_error" },
					})
					const clientKeyedEnv1 = yield* generatedClient.environments.create({
						headers: { "idempotency-key": "client-env-key-1" },
						payload: { name: "Client Keyed Env" },
					})
					const clientKeyedEnv2 = yield* generatedClient.environments.create({
						headers: { "idempotency-key": "client-env-key-1" },
						payload: { name: "Client Keyed Env" },
					})
					expect(clientKeyedEnv2).toEqual(clientKeyedEnv1)
					expect(new Set(sentEnvironmentIds).size).toBe(envCountBeforeClientKey + 1)
					const clientKeyedEnvConflict = yield* generatedClient.environments
						.create({
							headers: { "idempotency-key": "client-env-key-1" },
							payload: { name: "Different Client Keyed Env" },
						})
						.pipe(Effect.flip)
					expect(clientKeyedEnvConflict).toMatchObject({
						type: "error",
						error: { type: "conflict_error" },
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})

describe("Agent and environment field length limits", () => {
	const cases = [
		{
			label: "agent name",
			path: "/v1/agents",
			field: "name",
			limit: MAX_AGENT_NAME_LENGTH,
			makeCreateBody: (value: string) => ({ name: value, model: "gpt-4o-mini" }),
			makeUpdateBody: (value: string) => ({ version: 1, name: value }),
		},
		{
			label: "agent description",
			path: "/v1/agents",
			field: "description",
			limit: MAX_AGENT_DESCRIPTION_LENGTH,
			makeCreateBody: (value: string) => ({
				name: "Agent",
				model: "gpt-4o-mini",
				description: value,
			}),
			makeUpdateBody: (value: string) => ({ version: 1, description: value }),
		},
		{
			label: "agent system",
			path: "/v1/agents",
			field: "system",
			limit: MAX_AGENT_SYSTEM_LENGTH,
			makeCreateBody: (value: string) => ({
				name: "Agent",
				model: "gpt-4o-mini",
				system: value,
			}),
			makeUpdateBody: (value: string) => ({ version: 1, system: value }),
		},
		{
			label: "environment name",
			path: "/v1/environments",
			field: "name",
			limit: MAX_ENVIRONMENT_NAME_LENGTH,
			makeCreateBody: (value: string) => ({ name: value }),
			makeUpdateBody: (value: string) => ({ version: 1, name: value }),
		},
		{
			label: "environment description",
			path: "/v1/environments",
			field: "description",
			limit: MAX_ENVIRONMENT_DESCRIPTION_LENGTH,
			makeCreateBody: (value: string) => ({ name: "Environment", description: value }),
			makeUpdateBody: (value: string) => ({ version: 1, description: value }),
		},
	] as const

	for (const testCase of cases) {
		it(`enforces the ${testCase.limit}-character limit on ${testCase.label}`, async () => {
			const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
				makeAssistantReply(model, null, "ok", 1, 1),
			)
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const { fetch: apiFetch } = yield* makeApiHandler
						const atLimit = "😀".repeat(testCase.limit)
						const overLimit = "😀".repeat(testCase.limit + 1)
						expect(atLimit.length).toBe(testCase.limit * 2)

						const createOk = yield* sendRequest(apiFetch, {
							method: "POST",
							path: testCase.path,
							headers: AUTH_HEADERS,
							body: testCase.makeCreateBody(atLimit),
						})
						expect(createOk.status).toBe(201)
						const created = (yield* Effect.promise(() => createOk.json())) as {
							readonly id: string
							readonly name?: string
							readonly description?: string | null
							readonly system?: string | null
						}
						expect(created[testCase.field]).toBe(atLimit)

						const createTooLong = yield* sendRequest(apiFetch, {
							method: "POST",
							path: testCase.path,
							headers: AUTH_HEADERS,
							body: testCase.makeCreateBody(overLimit),
						})
						expect(createTooLong.status).toBe(400)
						const createErr = (yield* Effect.promise(() => createTooLong.json())) as {
							type: string
							error: { type: string; message: string }
						}
						expect(createErr.type).toBe("error")
						expect(createErr.error.type).toBe("invalid_request_error")
						expect(createErr.error.message).toContain(testCase.field)
						expect(createErr.error.message).toContain(String(testCase.limit))

						const updatedAtLimit = "🚀".repeat(testCase.limit)
						const updatedOverLimit = "🚀".repeat(testCase.limit + 1)
						const resourceId = created.id

						const updateTooLong = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `${testCase.path}/${resourceId}`,
							headers: AUTH_HEADERS,
							body: testCase.makeUpdateBody(updatedOverLimit),
						})
						expect(updateTooLong.status).toBe(400)
						const updateErr = (yield* Effect.promise(() => updateTooLong.json())) as {
							type: string
							error: { type: string; message: string }
						}
						expect(updateErr.type).toBe("error")
						expect(updateErr.error.type).toBe("invalid_request_error")
						expect(updateErr.error.message).toContain(testCase.field)
						expect(updateErr.error.message).toContain(String(testCase.limit))

						const updateOk = yield* sendRequest(apiFetch, {
							method: "POST",
							path: `${testCase.path}/${resourceId}`,
							headers: AUTH_HEADERS,
							body: testCase.makeUpdateBody(updatedAtLimit),
						})
						expect(updateOk.status).toBe(200)
						const updated = (yield* Effect.promise(() => updateOk.json())) as {
							readonly name?: string
							readonly description?: string | null
							readonly system?: string | null
						}
						expect(updated[testCase.field]).toBe(updatedAtLimit)
					}).pipe(Effect.scoped, Effect.provide(layer)),
				)
			} finally {
				await closeAll()
			}
		})
	}

	it("accepts a full-size agent sent with every character escaped, its MCP servers included", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const escaped = (text: string) =>
			Array.from(
				{ length: text.length },
				(_, index) => `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}`,
			).join("")
		const servers = Array.from({ length: MAX_MCP_SERVERS }, (_, index) => {
			const name = `s${index}`.padEnd(MAX_MCP_SERVER_NAME_LENGTH, "a")
			const prefix = `https://mcp${index}.example/`
			const url = prefix + "a".repeat(MAX_MCP_SERVER_URL_LENGTH - prefix.length)
			return `{"type":"url","name":"${escaped(name)}","url":"${escaped(url)}"}`
		})
		const rawBody = `{"name":"${escaped("😀".repeat(MAX_AGENT_NAME_LENGTH))}","model":"gpt-4o-mini","description":"${escaped(
			"😀".repeat(MAX_AGENT_DESCRIPTION_LENGTH),
		)}","system":"${escaped("😀".repeat(MAX_AGENT_SYSTEM_LENGTH))}","mcp_servers":[${servers.join(",")}]}`
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					expect(new TextEncoder().encode(rawBody).length).toBeLessThan(MAX_AGENT_BODY_BYTES)
					expect(
						new TextEncoder().encode(rawBody).length -
							servers.reduce((total, server) => total + server.length, 0),
					).toBeGreaterThan(MAX_REQUEST_BODY_BYTES)
					const created = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						rawBody,
					})
					expect(created.status).toBe(201)
					const body = (yield* Effect.promise(() => created.json())) as {
						readonly mcp_servers: ReadonlyArray<unknown>
					}
					expect(body.mcp_servers).toHaveLength(MAX_MCP_SERVERS)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("accepts a full-size agent sent with every character escaped, its tool declarations included", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		const escaped = (text: string) =>
			Array.from(
				{ length: text.length },
				(_, index) => `\\u${text.charCodeAt(index).toString(16).padStart(4, "0")}`,
			).join("")
		const tools: Array<{
			readonly type: "custom"
			readonly name: string
			readonly description: string
		}> = []
		const next = (index: number) => ({
			type: "custom" as const,
			name: `c${index}`,
			description: "a".repeat(MAX_CUSTOM_TOOL_DESCRIPTION_LENGTH),
		})
		const withSchema = (list: ReadonlyArray<unknown>) =>
			JSON.stringify(
				list.map((tool) => ({ ...(tool as object), input_schema: { type: "object" } })),
			)
		while (
			tools.length < MAX_CUSTOM_TOOLS &&
			withSchema([...tools, next(tools.length)]).length < MAX_AGENT_TOOLS_TEXT_LENGTH - 1024
		) {
			tools.push(next(tools.length))
		}
		const rawTools = tools
			.map(
				(tool) =>
					`{"type":"custom","name":"${tool.name}","description":"${escaped(tool.description)}","input_schema":{"type":"object"}}`,
			)
			.join(",")
		const rawBody = `{"name":"${escaped("😀".repeat(MAX_AGENT_NAME_LENGTH))}","model":"gpt-4o-mini","description":"${escaped(
			"😀".repeat(MAX_AGENT_DESCRIPTION_LENGTH),
		)}","system":"${escaped("😀".repeat(MAX_AGENT_SYSTEM_LENGTH))}","tools":[${rawTools}]}`
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					expect(withSchema(tools).length).toBeGreaterThan(MAX_AGENT_TOOLS_TEXT_LENGTH - 8192)
					expect(new TextEncoder().encode(rawBody).length).toBeLessThanOrEqual(MAX_AGENT_BODY_BYTES)
					const created = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						rawBody,
					})
					expect(created.status).toBe(201)
					const body = (yield* Effect.promise(() => created.json())) as {
						readonly tools: ReadonlyArray<unknown>
					}
					expect(body.tools).toHaveLength(tools.length)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("accepts a full-size non-ASCII agent payload past 160 KiB and advertises every limit in OpenAPI", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const body = {
						name: "😀".repeat(MAX_AGENT_NAME_LENGTH),
						model: "gpt-4o-mini",
						description: "😀".repeat(MAX_AGENT_DESCRIPTION_LENGTH),
						system: "😀".repeat(MAX_AGENT_SYSTEM_LENGTH),
					}
					const bodyBytes = new TextEncoder().encode(JSON.stringify(body)).length
					expect(bodyBytes).toBeGreaterThan(MAX_REQUEST_BODY_BYTES)
					expect(bodyBytes).toBeLessThan(MAX_AGENT_BODY_BYTES)

					const createdRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents/",
						headers: AUTH_HEADERS,
						body,
					})
					expect(createdRes.status).toBe(201)
					const created = (yield* Effect.promise(() => createdRes.json())) as {
						id: string
						name: string
						description: string
						system: string
					}
					expect(created.name).toBe(body.name)
					expect(created.description).toBe(body.description)
					expect(created.system).toBe(body.system)

					const tooLargeRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: `/v1/agents/${created.id}`,
						headers: AUTH_HEADERS,
						body: { version: 1, system: "x".repeat(MAX_AGENT_BODY_BYTES + 1) },
					})
					expect(tooLargeRes.status).toBe(413)

					const spec = openApiDocument<{
						paths: Record<
							string,
							Record<
								string,
								{
									requestBody?: { content?: { "application/json"?: { schema?: unknown } } }
									responses?: Record<
										string,
										{ content?: { "application/json"?: { schema?: unknown } } }
									>
								}
							>
						>
					}>()
					const schemaJson = (path: string, method: string) =>
						JSON.stringify(
							spec.paths[path]?.[method]?.requestBody?.content?.["application/json"]?.schema,
						)
					for (const json of [
						schemaJson("/v1/agents", "post"),
						schemaJson("/v1/agents/{agent_id}", "post"),
					]) {
						expect(json).toContain(`"maxLength":${MAX_AGENT_NAME_LENGTH}`)
						expect(json).toContain(`"maxLength":${MAX_AGENT_DESCRIPTION_LENGTH}`)
						expect(json).toContain(`"maxLength":${MAX_AGENT_SYSTEM_LENGTH}`)
					}
					for (const json of [
						schemaJson("/v1/environments", "post"),
						schemaJson("/v1/environments/{environment_id}", "post"),
					]) {
						expect(json).toContain(`"maxLength":${MAX_ENVIRONMENT_NAME_LENGTH}`)
						expect(json).toContain(`"maxLength":${MAX_ENVIRONMENT_DESCRIPTION_LENGTH}`)
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("persists worst-case max-length Unicode agent versions and environments intact in TenantDO", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)

					const agentId = AgentId.make("agent_do_size_emoji")
					const v1Id = AgentVersionId.make("aver_do_size_emoji_1")
					const v2Id = AgentVersionId.make("aver_do_size_emoji_2")

					const maxLengthModelId = (char: string) => {
						const prefix = "openai/"
						const remainingUnits = MAX_MODEL_ID_LENGTH - prefix.length
						const repeatCount = Math.floor(remainingUnits / char.length)
						const pad = "a".repeat(remainingUnits - repeatCount * char.length)
						return `${prefix}${pad}${char.repeat(repeatCount)}`
					}

					const emojiName = "😀".repeat(MAX_AGENT_NAME_LENGTH)
					const emojiSystem = "😀".repeat(MAX_AGENT_SYSTEM_LENGTH)
					const emojiDescription = "😀".repeat(MAX_AGENT_DESCRIPTION_LENGTH)
					const created = yield* tenant.createAgentV2({
						id: agentId,
						workspace_id: DEFAULT_WORKSPACE_ID,
						version_id: v1Id,
						name: emojiName,
						harness: "pi",
						replies_only: false,
						model_id: maxLengthModelId("😀"),
						provider_credential_id: "",
						model_effort: "",
						has_system: true,
						system: emojiSystem,
						has_description: true,
						description: emojiDescription,
						mcp_servers: "漢".repeat(MAX_MCP_SERVERS_TEXT_LENGTH),
						tools: "漢".repeat(MAX_AGENT_TOOLS_TEXT_LENGTH),
						skills: "[]",
						skill_history: "[]",
						subagents: NO_AGENT_SUBAGENTS,
						metadata_json: "{}",
					})
					expect(created.status).toBe("created")
					expect((yield* tenant.getAgentV2(agentId))?.system).toBe(emojiSystem)
					expect((yield* tenant.getAgentVersionV2(agentId, 1))?.name).toBe(emojiName)

					const rocketSystem = "🚀".repeat(MAX_AGENT_SYSTEM_LENGTH)
					const updated = yield* tenant.updateAgentV2({
						id: agentId,
						expected_version: 1,
						version_id: v2Id,
						name: "🚀".repeat(MAX_AGENT_NAME_LENGTH),
						harness: "pi",
						replies_only: false,
						model_id: maxLengthModelId("🚀"),
						provider_credential_id: "",
						model_effort: "",
						has_system: true,
						system: rocketSystem,
						has_description: true,
						description: "🚀".repeat(MAX_AGENT_DESCRIPTION_LENGTH),
						mcp_servers: "語".repeat(MAX_MCP_SERVERS_TEXT_LENGTH),
						tools: "語".repeat(MAX_AGENT_TOOLS_TEXT_LENGTH),
						skills: "[]",
						skill_history: "[]",
						subagents: NO_AGENT_SUBAGENTS,
						metadata_json: "{}",
					})
					expect(updated.status).toBe("ok")
					expect((yield* tenant.getAgentV2(agentId))?.system).toBe(rocketSystem)
					expect((yield* tenant.getAgentVersionV2(agentId, 1))?.system).toBe(emojiSystem)

					for (const [suffix, char] of [
						["bmp", "漢"],
						["nul", "\u0000"],
					] as const) {
						const id = AgentId.make(`agent_do_size_${suffix}`)
						const versionId = AgentVersionId.make(`aver_do_size_${suffix}_1`)
						const system = char.repeat(MAX_AGENT_SYSTEM_LENGTH)
						const res = yield* tenant.createAgentV2({
							id,
							workspace_id: DEFAULT_WORKSPACE_ID,
							version_id: versionId,
							name: char.repeat(MAX_AGENT_NAME_LENGTH),
							harness: "pi",
							replies_only: false,
							model_id: maxLengthModelId(char),
							provider_credential_id: "",
							model_effort: "",
							has_system: true,
							system,
							has_description: true,
							description: char.repeat(MAX_AGENT_DESCRIPTION_LENGTH),
							mcp_servers: NO_MCP_SERVERS,
							tools: NO_AGENT_TOOLS,
							skills: "[]",
							skill_history: "[]",
							subagents: NO_AGENT_SUBAGENTS,
							metadata_json: "{}",
						})
						expect(res.status).toBe("created")
						expect((yield* tenant.getAgentV2(id))?.system).toBe(system)
					}

					const envId = EnvironmentId.make("env_do_size_emoji")
					const envCreated = yield* tenant.createEnvironmentV2({
						id: envId,
						workspace_id: DEFAULT_WORKSPACE_ID,
						name: "😀".repeat(MAX_ENVIRONMENT_NAME_LENGTH),
						description: "😀".repeat(MAX_ENVIRONMENT_DESCRIPTION_LENGTH),
						config_json: JSON.stringify({
							type: "cloud",
							networking: {
								type: "limited",
								allow_mcp_servers: false,
								allow_package_managers: true,
								allowed_hosts: ["api.openai.com"],
							},
						}),
						metadata_json: "{}",
					})
					expect(envCreated.status).toBe("created")

					const rocketEnvName = "🚀".repeat(MAX_ENVIRONMENT_NAME_LENGTH)
					const envUpdated = yield* tenant.updateEnvironmentV2({
						id: envId,
						expected_version: 1,
						name: rocketEnvName,
						description: "🚀".repeat(MAX_ENVIRONMENT_DESCRIPTION_LENGTH),
						config_json: JSON.stringify({ type: "cloud", networking: { type: "unrestricted" } }),
					})
					expect(envUpdated.status).toBe("ok")
					expect((yield* tenant.getEnvironmentV2(envId))?.name).toBe(rocketEnvName)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("persists maximum initial messages on session creation through direct SessionDO storage", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "received", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Reporter", model: "gpt-4o-mini" },
					})
					expect(agentRes.status).toBe(201)
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Cloud" },
					})
					expect(envRes.status).toBe(201)
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const max = MAX_SESSION_INITIAL_MESSAGES_BYTES
					const samples = [
						{ label: "ascii", messages: fullAsciiInitialMessages() },
						{ label: "under", messages: mixedInitialMessagesAt(max - 1) },
						{ label: "exact", messages: mixedInitialMessagesAt(max) },
					] as const

					for (const { label, messages } of samples) {
						const sessRes = yield* sendRequest(apiFetch, {
							method: "POST",
							path: "/v1/sessions",
							headers: AUTH_HEADERS,
							body: {
								agent: agent.id,
								environment_id: env.id,
								title: "漢".repeat(128),
								initial_events: messages.map((text) => ({
									type: "user.message",
									content: [{ type: "text", text }],
								})),
							},
						})
						expect(sessRes.status, label).toBe(201)
						const session = (yield* Effect.promise(() => sessRes.json())) as { id: string }
						const recordedTexts: Array<string> = []
						let page: string | null = null
						do {
							const query = new URLSearchParams({ limit: "100" })
							if (page !== null) {
								query.set("page", page)
							}
							const eventsRes = yield* sendRequest(apiFetch, {
								method: "GET",
								path: `/v1/sessions/${session.id}/events?${query}`,
								headers: AUTH_HEADERS,
							})
							expect(eventsRes.status, label).toBe(200)
							const body = (yield* Effect.promise(() => eventsRes.json())) as {
								readonly data: ReadonlyArray<{
									readonly type: string
									readonly content?: ReadonlyArray<{
										readonly type: string
										readonly text?: string
									}>
								}>
								readonly next_page: string | null
							}
							for (const event of body.data) {
								if (event.type === "user.message") {
									recordedTexts.push(
										(event.content ?? [])
											.filter((block) => block.type === "text")
											.map((block) => block.text ?? "")
											.join("\n"),
									)
								}
							}
							page = body.next_page
						} while (page !== null)
						expect(recordedTexts.length, label).toBe(messages.length)
						expect(
							recordedTexts.every((text, index) => text === messages[index]),
							label,
						).toBe(true)
					}
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	}, 30_000)
})
