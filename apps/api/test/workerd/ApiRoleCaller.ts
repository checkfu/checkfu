import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Struct from "effect/Struct"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { ApiWorker, bindApiAs } from "../../src/Api.ts"
import type { ApiShape } from "../../src/Api.ts"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { emptyTokenCounts } from "@checkfu/domain/Usage/UsageTypes"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"

export class ApiRoleCaller extends Cloudflare.Worker<ApiRoleCaller, Record<never, never>>()(
	"ApiRoleCaller",
) {}

const client = (name: "ContentApi" | "PlainApi" | "AppApi") =>
	Cloudflare.Workers.makeRpcStub<ApiShape>(
		Effect.map(Cloudflare.Workers.WorkerEnvironment, Struct.get(name)),
	)

export type ApiRoleProbeResult =
	| { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly message: string }

const probe = <A, E extends Error, R>(
	call: Effect.Effect<A, E, R>,
): Effect.Effect<ApiRoleProbeResult, never, R> =>
	Effect.match(call, {
		onSuccess: (value) => ({ ok: true, value }),
		onFailure: (error) => ({ ok: false, message: error.message }),
	})

const mount = "/mnt/artifacts/role-probe"
const store = "role-probe"
const path = "/probe.md"
const missingArtifact = "art_00000000000000000000000000000000"

type ApiClient = ReturnType<typeof client>
const probes: Record<
	keyof ApiShape,
	(api: ApiClient, session: string) => Effect.Effect<ApiRoleProbeResult>
> = {
	beginModelUsage: (api, session) =>
		probe(
			api.beginModelUsage({
				session_id: SessionId.make(session),
				request_id: "role-probe",
				turn: 1,
				provider: "openai",
				model: "gpt-4o-mini",
				pricing_json: '{"type":"unknown","reason":"price_unavailable"}',
			}),
		),
	settleModelUsage: (api, session) =>
		probe(
			api.settleModelUsage({
				session_id: SessionId.make(session),
				request_id: "role-probe",
				usage_known: false,
				...emptyTokenCounts,
				cost: { type: "unknown", micro_usd: null },
			}),
		),
	startMcpAuthorization: (api) =>
		probe(
			api.startMcpAuthorization({
				vault_id: "vault_role_probe",
				credential_id: null,
				server_url: "https://tools.example/mcp",
				display_name: null,
				attempt: "role-attempt",
				nonce: "role-nonce",
				state: "role-state",
				browser: "role-browser",
				origin: "https://dashboard.example",
				scope: "read",
			}),
		),
	stageMcpAuthorization: (api) =>
		probe(
			api.stageMcpAuthorization(
				"vault_role_probe",
				"role-attempt",
				"nonce",
				"state",
				"code",
				null,
				"https://dashboard.example/connections/callback",
			),
		),
	confirmMcpAuthorization: (api) =>
		probe(api.confirmMcpAuthorization("vault_role_probe", "role-attempt", "nonce", "browser")),
	mcpAuthorizationStatus: (api) =>
		probe(api.mcpAuthorizationStatus("vault_role_probe", "vcrd_role_probe")),
	previewMcpTools: (api) =>
		probe(
			api.previewMcpTools({
				vault_id: "vault_role_probe",
				credential_id: "vcrd_role_probe",
				server_url: "https://tools.example/mcp",
			}),
		),
	previewOpenApi: (api) => probe(api.previewOpenApi({})),
	checkCatalogCredential: (api) =>
		probe(
			api.checkCatalogCredential({
				service: "role-probe",
				credential: "token",
				token: "integration-role-probe",
			}),
		),
	credentialAccess: (api) => probe(api.credentialAccess("vault_role_probe", "vcrd_role_probe")),
	credentialReconnectRequired: (api) =>
		probe(
			api.credentialReconnectRequired("vault_role_probe", "vcrd_role_probe", 1, "invalid_grant"),
		),
	resolveArtifactVersion: (api) => probe(api.resolveArtifactVersion(missingArtifact, 1)),
	resolvePublication: (api) => probe(api.resolvePublication("role-probe")),
	authorizePublicationAccess: (api) =>
		probe(api.authorizePublicationAccess("role-probe", DEFAULT_WORKSPACE_ID)),
	artifactData: (api) =>
		probe(
			api.artifactData(
				{ kind: "publication", address: "role-probe" },
				{
					operation: "list",
					collection: "notes",
					id: "",
					body: "",
					page: "",
					limit: "",
					idempotency_key: "",
					caller: "role-probe",
				},
			),
		),
	memoryMounts: (api, session) => probe(api.memoryMounts(session)),
	machineCredentials: (api, session) => probe(api.machineCredentials(session)),
	memoryList: (api, session) => probe(api.memoryList(session, store, [])),
	memoryStat: (api, session) => probe(api.memoryStat(session, store, path)),
	memoryRead: (api, session) => probe(api.memoryRead(session, store, path)),
	memoryReadRange: (api, session) =>
		probe(api.memoryReadRange(session, store, path, { offset: 0, length: 1 })),
	memoryWrite: (api, session) => probe(api.memoryWrite(session, store, path, "probe", false)),
	memoryReplace: (api, session) =>
		probe(api.memoryReplace(session, store, path, "probe", "0".repeat(64))),
	memoryRemove: (api, session) => probe(api.memoryRemove(session, store, path, null)),
	artifactMounts: (api, session) => probe(api.artifactMounts(session)),
	artifactFiles: (api, session) => probe(api.artifactFiles(session, mount, null)),
	artifactRead: (api, session) => probe(api.artifactRead(session, mount, "probe.md", 0, 1)),
	sessionArtifactSourceCheck: (api, session) =>
		probe(api.sessionArtifactSourceCheck(session, 1, mount, ["probe.md"])),
	sessionFileSave: (api, session) =>
		probe(
			api.sessionFileSave(
				session,
				1,
				{ directory: "/workspace", path: "probe.md" },
				new Uint8Array(),
			),
		),
	sessionArtifactSave: (api, session) =>
		probe(
			api.sessionArtifactSave(
				session,
				1,
				"Probe",
				[{ path: "probe.md", file_id: "file_00000000000000000000000000000000" }],
				"",
			),
		),
	storeWorkBody: (api) => probe(api.storeWorkBody(new Uint8Array())),
	takeWorkBody: (api) => probe(api.takeWorkBody("file_00000000000000000000000000000000")),
	dropWorkBody: (api) => probe(api.dropWorkBody("file_00000000000000000000000000000000")),
	sessionAutomationMcp: (api, session) =>
		probe(
			api.sessionAutomationMcp(
				session,
				1,
				JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
			),
		),
	sessionArtifactData: (api, session) =>
		probe(
			api.sessionArtifactData(session, 1, "Probe", {
				operation: "list",
				collection: "notes",
				id: "",
				data: "",
				page: "",
				limit: 0,
				key: "",
			}),
		),
}

const probeAll = (api: ApiClient, session: string) =>
	Effect.map(
		Effect.forEach(Object.entries(probes), ([name, run]) =>
			Effect.map(run(api, session), (result) => [name, result] as const),
		),
		(entries) => Object.fromEntries(entries),
	)

export default ApiRoleCaller.make(
	{ main: import.meta.url, compatibility: { date: COMPATIBILITY_DATE } },
	Effect.gen(function* () {
		const worker = yield* Cloudflare.Worker
		const harness = yield* bindApiAs("harness", ApiWorker)
		const target = yield* ApiWorker
		yield* worker.bind`role probes for ${target}`({
			bindings: [
				{ type: "service", name: "AppApi", service: target.workerName, props: { caller: "app" } },
				{
					type: "service",
					name: "ContentApi",
					service: target.workerName,
					props: { caller: "content" },
				},
				{ type: "service", name: "PlainApi", service: target.workerName },
			],
		})
		const content = client("ContentApi")
		const plain = client("PlainApi")
		const app = client("AppApi")
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const url = new URL(request.url, "http://fixture.test")
				const { pathname } = url
				if (pathname === "/health") {
					return HttpServerResponse.empty({ status: 200 })
				}
				if (pathname.startsWith("/v1/")) {
					const env = yield* Cloudflare.Workers.WorkerEnvironment
					const binding = env["PlainApi"] as { fetch(request: Request): Promise<Response> }
					const forwarded = yield* HttpServerRequest.toWeb(request)
					const response = yield* Effect.promise(() => binding.fetch(forwarded))
					return HttpServerResponse.fromWeb(response)
				}
				const session = url.searchParams.get("session_id") ?? ""
				if (pathname === "/memory-file") {
					const name = url.searchParams.get("store") ?? ""
					const file = url.searchParams.get("path") ?? ""
					return HttpServerResponse.jsonUnsafe({
						stat: yield* harness.memoryStat(session, name, file),
						read: yield* harness.memoryRead(session, name, file),
					})
				}
				if (pathname === "/memory-range") {
					const name = url.searchParams.get("store") ?? ""
					const file = url.searchParams.get("path") ?? ""
					const offset = Number(url.searchParams.get("offset"))
					const length = url.searchParams.get("length")
					const result = yield* harness.memoryReadRange(session, name, file, {
						offset,
						...(length === null ? {} : { length: Number(length) }),
					})
					return HttpServerResponse.jsonUnsafe(
						result === null || result === "busy"
							? result
							: {
									...result,
									bytes: Array.from(result.bytes),
									buffer_size: result.bytes.buffer.byteLength,
								},
					)
				}
				return HttpServerResponse.jsonUnsafe({
					app: yield* probeAll(app, session),
					harness: yield* probeAll(harness, session),
					content: yield* probeAll(content, session),
					plain: yield* probeAll(plain, session),
				})
			}),
		}
	}),
)
