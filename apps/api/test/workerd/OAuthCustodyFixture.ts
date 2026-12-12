import { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { readBoundedBodyResult } from "@checkfu/sdk/Security"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import {
	rewrapPlaintextProviderCredentials,
	rewrapPlaintextVaultCustody,
} from "../../src/Connection/Connection.do.ts"
import {
	CustodyCipher,
	VAULT_ENCRYPTION_ENVELOPE_PREFIX,
	canSealCustody,
	makeAesGcmCustodyCipher,
	plaintextCustodyCipher,
	unconfiguredCustodyCipher,
	withCustodySealCapability,
} from "../../src/Connection/CustodyCipher.ts"
import type { CustodyCipherService } from "../../src/Connection/CustodyCipher.ts"
import { CustodyCipherLive } from "../../src/Connection/CustodyCipherLive.ts"
import { makeMcpProxy } from "../../src/Connection/McpProxy.ts"
import type { McpProxyUpstream } from "../../src/Connection/McpProxy.ts"
import { makeProviderCredentials } from "../../src/Connection/ProviderCredentials.ts"
import { makeSecretCustody } from "../../src/Connection/SecretCustody.ts"
import type { CustodySql } from "../../src/Connection/SecretCustody.ts"
import { placedStub } from "../../src/Placement.ts"
import {
	initialTokens,
	openOAuthCustodyFixture,
	profile,
	rotation,
	target,
} from "../helpers/OAuthCustodyFixture.ts"

const makeLazyCipher = (resolve: () => CustodyCipherService): CustodyCipherService => {
	let cached: CustodyCipherService | undefined
	const current = () => (cached ??= resolve())
	return withCustodySealCapability(
		{
			seal: (plaintext, aad) => current().seal(plaintext, aad),
			open: (stored, aad) => current().open(stored, aad),
			isSealed: (stored) => current().isSealed(stored),
		},
		() => canSealCustody(current()),
	)
}

class OAuthCustodyProbe extends Cloudflare.DurableObject<OAuthCustodyProbe>()(
	"OAuthCustodyProbe",
	Effect.map(Cloudflare.DurableObjectState, ({ raw }) =>
		Effect.sync(() => {
			const { storage } = raw
			const sql: CustodySql = {
				exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
				transaction: (run) => storage.transactionSync(run),
			}
			const dispatched = Promise.withResolvers<void>()
			const eraseDispatched = Promise.withResolvers<void>()
			const eraseReply = Promise.withResolvers<Response>()
			const calls = () => storage.kv.get<number>("provider-calls") ?? 0
			const owner = openOAuthCustodyFixture(sql, {
				retain: (promise) => raw.waitUntil(promise),
				fetch: async (input, init) => {
					const request = new Request(input, init)
					const body = new URLSearchParams(await request.text())
					if (
						request.url !== profile.token_endpoint ||
						body.get("grant_type") !== "refresh_token" ||
						body.get("resource") !== target ||
						body.get("client_id") !== profile.client_id
					) {
						throw new Error("Fixture dispatch did not match its grant.")
					}
					storage.kv.put("provider-calls", calls() + 1)
					switch (body.get("refresh_token")) {
						case "fixture-refresh-lost":
							if (storage.kv.get<boolean>("lost-sent") === true) {
								// The provider rotated this token when it was first sent.
								return Response.json({ error: "invalid_grant" }, { status: 400 })
							}
							storage.kv.put("lost-sent", true)
							dispatched.resolve()
							// The driver kills this Worker before a token reply is delivered.
							return new Promise<Response>(() => {})
						case "fixture-refresh-erased":
							eraseDispatched.resolve()
							return eraseReply.promise
						case initialTokens.refresh_token:
							return Response.json(rotation)
						default:
							throw new Error("The fixture received an unexpected refresh token.")
					}
				},
			})
			const phase = (id: string) => {
				const current = owner.grants.read(id)
				return current.type === "held" ? current.grant.lifecycle.phase : current.type
			}
			const pair = (id: string, access: string | null, refresh: string | null) => {
				const current = owner.grants.read(id)
				return (
					current.type === "held" &&
					current.grant.access_token === access &&
					current.grant.refresh_token === refresh
				)
			}
			return {
				interruptRefresh: () =>
					Effect.promise(async () => {
						const active = owner.authorize("active")
						const rotated = await Promise.all([
							owner.credentials.resolve("active", target),
							owner.credentials.resolve("active", target),
						])
						const authorized = owner.authorize("lost", {
							...initialTokens,
							refresh_token: "fixture-refresh-lost",
						})
						const pending = owner.credentials.resolve("lost", target)
						raw.waitUntil(pending.then(() => undefined))
						await dispatched.promise
						return {
							active,
							rotated: rotated.every(
								(result) => "held" in result && result.held.token === rotation.access_token,
							),
							authorized,
							pending: phase("lost"),
							calls: calls(),
						}
					}),
				recover: () =>
					Effect.promise(async () => {
						const before = phase("lost")
						const outcome = await owner.credentials.resolve("lost", target)
						const retry = await owner.credentials.resolve("lost", target)
						const active = await owner.credentials.resolve("active", target)
						return {
							before,
							refused: "refused" in outcome && "refused" in retry,
							recovered: phase("lost"),
							calls: calls(),
							clearedLostTokens: pair("lost", null, null),
							rotatedGrant: "held" in active && active.held.token === rotation.access_token,
							persistedRotation: pair("active", rotation.access_token, rotation.refresh_token),
							deniedElsewhere:
								"refused" in
								(await owner.credentials.resolve("active", "https://elsewhere.example.test/mcp")),
						}
					}),
				eraseDuringRefresh: () =>
					Effect.promise(async () => {
						const authorized = owner.authorize("erased", {
							...initialTokens,
							refresh_token: "fixture-refresh-erased",
						})
						const pending = owner.credentials.resolve("erased", target)
						await eraseDispatched.promise
						owner.custody.erase("erased")
						eraseReply.resolve(Response.json(rotation))
						const outcome = await pending
						const retry = await owner.credentials.resolve("erased", target)
						const serialized = JSON.stringify(
							Array.from(sql.exec("SELECT * FROM oauth_grants WHERE credential_id = ?", "erased")),
						)
						return {
							authorized,
							refused: "refused" in outcome && "refused" in retry,
							erased: phase("erased"),
							calls: calls(),
							clearedErasedTokens:
								!serialized.includes("fixture-access-") && !serialized.includes("fixture-refresh-"),
						}
					}),
				verifyHardening: () =>
					Effect.promise(async () => {
						// 1) CustodyCipher capability + lazy wrapper + decrypt_only on real workerd SQLite.
						const vaultScope = "vlt_workerd_hardening"
						const providerScope = "provider_workerd_hardening"
						const providerId = ProviderCredentialId.make(`pcrd_${"77".repeat(16)}`)
						const decryptOnly = makeAesGcmCustodyCipher({
							keys: ["workerd-key-v1"],
							mode: "decrypt_only",
						})
						const lazyUnconfigured = makeLazyCipher(() => unconfiguredCustodyCipher)
						const lazyActive = makeLazyCipher(() =>
							makeAesGcmCustodyCipher({ keys: ["workerd-active-key-v1"] }),
						)

						const plainVault = { cipher: plaintextCustodyCipher, scope: vaultScope }
						const plainProviders = { cipher: plaintextCustodyCipher, scope: providerScope }
						const plainCustody = makeSecretCustody(sql, undefined, plainVault)
						plainCustody.put(
							"legacy_vault_cred",
							{
								token: "workerd-legacy-plain-token",
								auth: {
									type: "static_secret",
									scope: { match: "exact", targets: [target] },
									send: { type: "header", name: "Authorization", value: "Bearer {token}" },
								},
							},
							"create",
						)
						const plainProviderStore = makeProviderCredentials(
							sql,
							async () => new Response("ok"),
							Date.now,
							plainProviders,
						)
						plainProviderStore.create(
							providerId,
							"typesafe",
							"Workerd Legacy Key",
							{},
							Redacted.make("ts-workerd-legacy-plain"),
							null,
						)

						const decryptOnlyRewrap = {
							vault: rewrapPlaintextVaultCustody(sql, { cipher: decryptOnly, scope: vaultScope }),
							provider: rewrapPlaintextProviderCredentials(sql, {
								cipher: decryptOnly,
								scope: providerScope,
							}),
						}
						const unconfiguredRewrap = {
							vault: rewrapPlaintextVaultCustody(sql, {
								cipher: lazyUnconfigured,
								scope: vaultScope,
							}),
							provider: rewrapPlaintextProviderCredentials(sql, {
								cipher: lazyUnconfigured,
								scope: providerScope,
							}),
						}
						const unconfiguredReadToken =
							makeSecretCustody(sql, undefined, {
								cipher: lazyUnconfigured,
								scope: vaultScope,
							}).read("legacy_vault_cred")?.token ?? null
						const unconfiguredListedIds = makeProviderCredentials(
							sql,
							async () => new Response("ok"),
							Date.now,
							{ cipher: lazyUnconfigured, scope: providerScope },
						)
							.list(null, 10)
							.data.map((row) => row.id)

						const activeRewrap = {
							vault: rewrapPlaintextVaultCustody(sql, { cipher: lazyActive, scope: vaultScope }),
							provider: rewrapPlaintextProviderCredentials(sql, {
								cipher: lazyActive,
								scope: providerScope,
							}),
						}
						const rawVaultSecret = (
							Array.from(
								sql.exec("SELECT secret FROM secrets WHERE credential_id = ?", "legacy_vault_cred"),
							)[0] as { readonly secret: string } | undefined
						)?.secret
						const rawProviderSecret = (
							Array.from(
								sql.exec("SELECT secret FROM provider_credentials WHERE id = ?", providerId),
							)[0] as { readonly secret: string } | undefined
						)?.secret

						// 2) McpProxy security & OOM hardening inside real workerd Web Streams.
						const secret = "tok_workerd_mcp_secret_xyz123456789"
						const redirects: Array<RequestRedirect | undefined> = []
						let upstreamCalls = 0
						const buildProxy = (
							defaultPolicy: "never" | "always_ask",
							maxRequestBodyBytes?: number,
						) =>
							makeMcpProxy(
								{
									tenantId: "t_workerd",
									sessionId: "ses_workerd",
									upstreams: new Map<string, McpProxyUpstream>([
										[
											"github",
											{
												serverName: "github",
												upstreamUrl: "https://mcp.workerd.test/github",
												defaultPolicy,
												policyByTool: { list_issues: "always_allow" },
											},
										],
									]),
								},
								{
									getToken: async () => ({ accessToken: secret, expiresAtMs: 9_999_999_999_999 }),
									refreshToken: async () => ({
										accessToken: secret,
										expiresAtMs: 9_999_999_999_999,
									}),
									...(maxRequestBodyBytes === undefined ? {} : { maxRequestBodyBytes }),
									fetchUpstream: async (_input, init) => {
										upstreamCalls += 1
										redirects.push(init?.redirect)
										return new Response(
											JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
											{ status: 200, headers: { "content-type": "application/json" } },
										)
									},
								},
							)

						const neverProxy = buildProxy("never")
						const askProxy = buildProxy("always_ask")
						const protoStatuses: Array<number> = []
						for (const toolName of ["toString", "constructor", "valueOf"]) {
							const body = JSON.stringify({
								jsonrpc: "2.0",
								id: toolName,
								method: "tools/call",
								params: { name: toolName },
							})
							protoStatuses.push(
								(
									await neverProxy.forward(
										"github",
										new Request("http://proxy.internal/mcp/github", { method: "POST", body }),
									)
								).status,
								(
									await askProxy.forward(
										"github",
										new Request("http://proxy.internal/mcp/github", { method: "POST", body }),
									)
								).status,
							)
						}
						const upstreamCallsAfterProto = upstreamCalls

						const allowedStatus = (
							await neverProxy.forward(
								"github",
								new Request("http://proxy.internal/mcp/github", {
									method: "POST",
									body: JSON.stringify({
										jsonrpc: "2.0",
										id: "ok",
										method: "tools/call",
										params: { name: "list_issues" },
									}),
								}),
							)
						).status
						const emptyDeleteStatus = (
							await neverProxy.forward(
								"github",
								new Request("http://proxy.internal/mcp/github", { method: "DELETE" }),
							)
						).status

						const cappedProxy = buildProxy("never", 256)
						const callsBeforeOversized = upstreamCalls
						const declaredTooLargeStatus = (
							await cappedProxy.forward(
								"github",
								new Request("http://proxy.internal/mcp/github", {
									method: "POST",
									headers: { "content-length": "4096" },
									body: "x".repeat(512),
								}),
							)
						).status
						const encoder = new TextEncoder()
						const streamedTooLargeStatus = (
							await cappedProxy.forward(
								"github",
								new Request("http://proxy.internal/mcp/github", {
									method: "POST",
									body: new ReadableStream<Uint8Array>({
										start(controller) {
											controller.enqueue(encoder.encode("y".repeat(200)))
											controller.enqueue(encoder.encode("y".repeat(200)))
											controller.close()
										},
									}),
								}),
							)
						).status
						const callsAfterOversized = upstreamCalls

						// Multi-MiB newline-free SSE response flushes incrementally and scrubs split secrets.
						let finishSse: (() => void) | undefined
						const sseProxy = makeMcpProxy(
							{
								tenantId: "t_workerd",
								sessionId: "ses_sse",
								upstreams: new Map<string, McpProxyUpstream>([
									[
										"github",
										{
											serverName: "github",
											upstreamUrl: "https://mcp.workerd.test/github",
											defaultPolicy: "always_allow",
										},
									],
								]),
							},
							{
								getToken: async () => ({ accessToken: secret, expiresAtMs: 9_999_999_999_999 }),
								refreshToken: async () => ({
									accessToken: secret,
									expiresAtMs: 9_999_999_999_999,
								}),
								fetchUpstream: async () =>
									new Response(
										new ReadableStream<Uint8Array>({
											start(controller) {
												const pad = "z".repeat(70 * 1024)
												controller.enqueue(encoder.encode(`${pad}${secret.slice(0, 14)}`))
												controller.enqueue(
													encoder.encode(`${secret.slice(14)}${pad}${secret}${pad}`),
												)
												finishSse = () => {
													for (let i = 0; i < 30; i += 1) {
														controller.enqueue(encoder.encode(pad))
													}
													controller.close()
												}
											},
										}),
										{ status: 200, headers: { "content-type": "text/event-stream" } },
									),
							},
						)
						const sseResponse = await sseProxy.forward(
							"github",
							new Request("http://proxy.internal/mcp/github", { method: "GET" }),
						)
						if (sseResponse.body === null) {
							throw new Error("Expected SSE response body.")
						}
						const sseReader = sseResponse.body.getReader()
						const firstChunk = await Promise.race([
							sseReader.read(),
							new Promise<"timeout">((resolve) => {
								setTimeout(() => resolve("timeout"), 1000)
							}),
						])
						const flushedBeforeClose = firstChunk !== "timeout" && !firstChunk.done
						finishSse?.()
						const decoder = new TextDecoder()
						let sseText =
							firstChunk !== "timeout" && !firstChunk.done
								? decoder.decode(firstChunk.value, { stream: true })
								: ""
						while (true) {
							const next = await sseReader.read()
							if (next.done) {
								break
							}
							sseText += decoder.decode(next.value, { stream: true })
						}
						sseText += decoder.decode()
						const redactionCount = sseText.split("[redacted]").length - 1

						// 3) Bounded 512 KiB read (used by Connection.do.ts:dispatchJudgment) cancels oversized stream.
						let judgmentChunks = 0
						let judgmentCanceled = false
						const boundedJudgment = await readBoundedBodyResult({
							body: new ReadableStream<Uint8Array>({
								pull(controller) {
									judgmentChunks += 1
									if (judgmentChunks > 40) {
										controller.close()
										return
									}
									controller.enqueue(new Uint8Array(64 * 1024).fill(0x61))
								},
								cancel() {
									judgmentCanceled = true
								},
							}),
							contentLength: null,
							maximumBytes: 512 * 1024,
						})

						return {
							canSealDecryptOnly: canSealCustody(decryptOnly),
							canSealLazyUnconfigured: canSealCustody(lazyUnconfigured),
							canSealLazyActive: canSealCustody(lazyActive),
							decryptOnlyRewrap,
							unconfiguredRewrap,
							unconfiguredReadMatched: unconfiguredReadToken === "workerd-legacy-plain-token",
							unconfiguredListedProvider: unconfiguredListedIds.includes(providerId),
							activeRewrap,
							vaultSealed: rawVaultSecret?.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX) ?? false,
							providerSealed:
								rawProviderSecret?.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX) ?? false,
							protoStatuses,
							upstreamCallsAfterProto,
							allowedStatus,
							emptyDeleteStatus,
							redirects,
							declaredTooLargeStatus,
							streamedTooLargeStatus,
							oversizedForwarded: callsAfterOversized - callsBeforeOversized,
							flushedBeforeClose,
							sseBytesOver2MiB: sseText.length > 2 * 1024 * 1024,
							sseLeakedSecret: sseText.includes(secret),
							redactionCount,
							boundedJudgmentReason: boundedJudgment.ok ? "ok" : boundedJudgment.reason,
							judgmentCanceled,
							judgmentChunksBounded: judgmentChunks < 15,
						}
					}),
			}
		}),
	),
) {}

type DefaultCustodyShape = {
	readonly put: (
		token: string,
	) => Effect.Effect<{ readonly sealed: boolean; readonly leaked: boolean }>
	readonly read: () => Effect.Effect<{ readonly token: string | null }>
}

class DefaultCustodyProbe extends Cloudflare.DurableObject<
	DefaultCustodyProbe,
	DefaultCustodyShape
>()("DefaultCustodyProbe") {}

const DefaultCustodyProbeLive = DefaultCustodyProbe.make(
	Effect.map(Effect.all([Cloudflare.DurableObjectState, CustodyCipher]), ([{ raw }, cipher]) => {
		const { storage } = raw
		const custody = () =>
			makeSecretCustody(
				{
					exec: (query, ...bindings) => storage.sql.exec(query, ...bindings),
					transaction: (run) => storage.transactionSync(run),
				},
				undefined,
				{ cipher, scope: raw.id.name ?? raw.id.toString() },
			)
		const id = "default_cred"
		return Effect.succeed({
			put: (token: string) =>
				Effect.sync(() => {
					custody().put(
						id,
						{
							token,
							auth: {
								type: "static_secret",
								scope: { match: "exact", targets: [target] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							},
						},
						"create",
					)
					const stored = String(
						storage.sql.exec("SELECT secret FROM secrets WHERE credential_id = ?", id).one().secret,
					)
					return {
						sealed: stored.startsWith(VAULT_ENCRYPTION_ENVELOPE_PREFIX),
						leaked: stored.includes(token),
					}
				}),
			read: () => Effect.sync(() => ({ token: custody().read(id)?.token ?? null })),
		})
	}),
).pipe(Layer.provide(CustodyCipherLive))

export class OAuthCustodyTestWorker extends Cloudflare.Worker<
	OAuthCustodyTestWorker,
	Record<never, never>
>()("OAuthCustodyTestWorker") {}
export default OAuthCustodyTestWorker.make(
	{
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE, flags: ["nodejs_compat"] },
		dev: { port: 17_502 },
	},
	Effect.gen(function* () {
		const probe = placedStub(yield* OAuthCustodyProbe, {})
		const defaults = placedStub(yield* DefaultCustodyProbe, {})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				if (path === "/health") {
					return HttpServerResponse.empty({ status: 200 })
				}
				if (request.method !== "POST") {
					return HttpServerResponse.empty({ status: 405 })
				}
				switch (path) {
					case "/interrupt":
						return HttpServerResponse.jsonUnsafe(yield* probe("fixture").interruptRefresh())
					case "/recover":
						return HttpServerResponse.jsonUnsafe(yield* probe("fixture").recover())
					case "/erase":
						return HttpServerResponse.jsonUnsafe(yield* probe("fixture").eraseDuringRefresh())
					case "/hardening":
						return HttpServerResponse.jsonUnsafe(yield* probe("hardening").verifyHardening())
					case "/default-put":
						return HttpServerResponse.jsonUnsafe(
							yield* defaults("vlt_default").put("default-custody-token-7f3a"),
						)
					case "/default-read":
						return HttpServerResponse.jsonUnsafe(yield* defaults("vlt_default").read())
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}),
		}
	}).pipe(Effect.provide(DefaultCustodyProbeLive)),
)
