import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeAesGcmCustodyCipher } from "../src/Connection/CustodyCipher.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { traceCustody } from "../src/Webhooks/TraceCustody.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const Rewrap = Schema.decodeUnknownSync(
	Schema.Struct({
		type: Schema.Literal("custody_rewrap"),
		updated: Schema.Int,
		skipped: Schema.Int,
		locked: Schema.Int,
		next_cursor: Schema.NullOr(Schema.String),
	}),
)

describe("Custody rewrap", () => {
	it("sweeps the provider registry, every vault and every session one page at a time, for the root key only", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = (
						path: string,
						body: unknown,
						headers: Readonly<Record<string, string>> = AUTH_HEADERS,
					) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(fetch, {
								method: "POST",
								path,
								body,
								headers: { ...headers },
							})
							return { status: res.status, body: yield* Effect.promise(() => res.json()) }
						})
					const vaults: Array<string> = []
					for (const name of ["First", "Second"]) {
						const created = yield* call("/v1/vaults", { display_name: name })
						expect(created.status).toBe(201)
						vaults.push((created.body as { readonly id: string }).id)
					}
					const workspace = yield* call("/v1/workspaces", { name: "Second" })
					const workspaceId = (workspace.body as { readonly id: string }).id
					const tenant = (yield* TenantClient).forTenant(workspaceId)
					const others: Array<string> = []
					for (let index = 0; index < 26; index += 1) {
						const created = yield* call(
							"/v1/vaults",
							{ display_name: `Other ${index}` },
							{ ...AUTH_HEADERS, "x-checkfu-workspace": workspaceId },
						)
						others.push((created.body as { readonly id: string }).id)
					}
					// A vault whose creation stopped before the directory learned of it still holds secrets.
					const unregistered = `vlt_${"f".repeat(32)}`
					yield* tenant.createVault({
						id: unregistered,
						workspace_id: workspaceId,
						display_name: "Cut short",
						metadata_json: "{}",
					})
					others.push(unregistered)
					const collector = "https://collector.example/v1/traces"
					const sealedBy = (key: string) =>
						traceCustody(makeAesGcmCustodyCipher({ keys: [key] }), () => Effect.succeed(200))
					const headers = { "api-key": "secret" }
					const addExporter = (owner: string, id: string, key: string) =>
						Effect.gen(function* () {
							const sealed = yield* sealedBy(key).sealTraceHeaders(owner, id, collector, headers)
							yield* (yield* TenantClient).forTenant(owner).createExporter(
								owner,
								id,
								{
									name: id,
									endpoint: collector,
									protocol: "otlp_http_json",
									enabled: true,
									sample_rate: 1,
								},
								sealed ?? "",
								1,
							)
						})
					yield* addExporter(workspaceId, "otel_older", "older-collector-key")
					yield* addExporter(workspaceId, "otel_lost", "a-key-no-longer-configured")
					const noVaults = yield* call("/v1/workspaces", { name: "No vaults" })
					const noVaultsId = (noVaults.body as { readonly id: string }).id
					yield* addExporter(noVaultsId, "otel_no_vaults", "older-collector-key")
					const session = yield* createIdleSession(fetch)

					const named = yield* call("/v1/api_keys", { name: "operator" })
					const secret = (named.body as { readonly secret: string }).secret
					const refused = yield* call(
						"/v1/custody/rewrap",
						{ direction: "rotate" },
						{ authorization: `Bearer ${secret}` },
					)
					expect(refused.status).toBe(403)
					expect(JSON.stringify(refused.body)).toContain(
						"Only the deployment's root API key can rewrap stored secrets.",
					)
					expect(base.custodyRewraps).toEqual([])

					const pages = []
					let cursor: string | null | undefined
					do {
						const page = yield* call("/v1/custody/rewrap", {
							direction: "rotate",
							...(cursor === undefined ? {} : { cursor }),
						})
						expect(page.status, JSON.stringify(page.body)).toBe(200)
						const decoded = Rewrap(page.body)
						pages.push(decoded)
						cursor = decoded.next_cursor
					} while (cursor !== null)

					expect(
						pages.map((page) => page.next_cursor?.slice(0, page.next_cursor.indexOf(":"))),
					).toEqual([
						"signing_keys",
						"oauth_clients",
						"vault",
						"vault",
						"vault",
						"vault",
						"session",
						undefined,
					])
					// The 27 vaults of the second workspace take two pages, its trace exporters count on the last.
					expect(pages.map(({ updated, locked }) => [updated, locked])).toEqual([
						[1, 0],
						[1, 0],
						[1, 0],
						[25, 0],
						[3, 1],
						[1, 0],
						[2, 0],
						[0, 0],
					])
					expect(base.custodyRewraps.map(({ holder, id }) => `${holder} ${id}`)).toEqual([
						"vault model-provider-credentials",
						"vault caller-signing-keys",
						"vault oauth-clients",
						...others.toSorted().map((id) => `vault ${id}`),
						...vaults.toSorted().map((id) => `vault ${id}`),
						`session ${session.id}`,
					])
					expect(base.custodyRewraps.every(({ direction }) => direction === "rotate")).toBe(true)

					const delivers = (id: string, key: string, owner = workspaceId) =>
						Effect.gen(function* () {
							const [row] = yield* (yield* TenantClient).forTenant(owner).listExporters(owner, id)
							const sent = sealedBy(key).sendTrace(
								owner,
								id,
								collector,
								row?.sealed ?? "",
								"{}",
								"otlp_http_json",
							)
							return (yield* sent) === 200
						})
					expect(yield* delivers("otel_older", "test-collector-key")).toBe(true)
					expect(yield* delivers("otel_lost", "a-key-no-longer-configured")).toBe(true)
					expect(yield* delivers("otel_no_vaults", "test-collector-key", noVaultsId)).toBe(true)

					const auditResponse = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/audit?limit=100",
						headers: { ...AUTH_HEADERS },
					})
					const audited = (yield* Effect.promise(() => auditResponse.json())) as {
						readonly data: ReadonlyArray<{ readonly action: string; readonly resource_id: string }>
					}
					expect(
						audited.data
							.filter(({ action }) => action === "custody.rewrapped")
							.map(({ resource_id }) => resource_id)
							.toReversed(),
					).toEqual(["start", ...pages.slice(0, 6).map((page) => page.next_cursor)])

					yield* addExporter(workspaceId, "otel_resumed", "older-collector-key")
					const resumed = yield* call("/v1/custody/rewrap", {
						direction: "rotate",
						cursor: pages[3]?.next_cursor,
					})
					expect(Rewrap(resumed.body)).toMatchObject({
						updated: 3,
						locked: 1,
						next_cursor: pages[4]?.next_cursor,
					})
					expect(yield* delivers("otel_resumed", "test-collector-key")).toBe(true)

					for (const cursor of ["agents:x", "vault:vlt_1"]) {
						const malformed = yield* call("/v1/custody/rewrap", { direction: "rotate", cursor })
						expect(malformed.status).toBe(400)
					}
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})
})
