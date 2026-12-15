import type { FixedRequestHeaders } from "./FixedRequestHeaders.ts"
import { readBoundedBodyResult } from "@checkfu/sdk/Security"
import { allowLoopbackMcp, makeMcpNetwork } from "./McpDestination.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Context from "effect/Context"
import { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import {
	MODEL_PROVIDER_HEADER,
	PROVIDER_CREDENTIAL_REGISTRY,
} from "./ProviderCredentialRegistry.ts"
import type { StoredProviderDefinition } from "./ProviderCredentialRegistry.ts"
import { makeProviderCredentials } from "./ProviderCredentials.ts"
import { OAUTH_CLIENT_REGISTRY } from "./OAuthClientRegistry.ts"
import { CALLER_SIGNING_KEYS, makeCallerSigning } from "./CallerSigning.ts"
import type { ConnectSignIn, OAuthClientChange, OAuthClientInput } from "./OAuthClientRegistry.ts"
import { makeConnectSignIns, makeOAuthClients } from "./OAuthClients.ts"
import type { ProviderCredentialChange } from "./ProviderCredentials.ts"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Schema from "effect/Schema"
import type { CallerClaims, McpToolDescriptor } from "@checkfu/pi/mcp"
import type { ApiRequest } from "@checkfu/pi/openapi"
import { ApiWorker, bindApiAs } from "../Api.ts"
import type { CredentialAccess } from "../Api.ts"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import { gitHubAddress, githubBaseUrl } from "../Workspace/Repositories.ts"
import { makeMachineFetch } from "./MachineFetch.ts"
import { makeVaultApi } from "./VaultApi.ts"
import type { McpEventRpcRequest } from "./McpEventRpc.ts"
import { makeVaultChannelFile } from "./VaultChannelFile.ts"
import type { ChannelImageRequest, ChannelImageSource } from "./VaultChannelFile.ts"
import { makeVaultCatalogPoll } from "./VaultCatalogPoll.ts"
import type { VaultCatalogPollInput } from "./VaultCatalogPoll.ts"
import { makeSecretCustody } from "./SecretCustody.ts"
import type { CustodySql, HeldSecret, PutMode, PutOutcome } from "./SecretCustody.ts"
import { makeOAuthGrantStore } from "./OAuthGrantStore.ts"
import { makeOAuthCredentials } from "./OAuthCredentials.ts"
import { makeOAuthAuthorizations } from "./OAuthAuthorizations.ts"
import { makeOAuthOwner } from "./OAuthOwner.ts"
import type { OAuthConnectionStart } from "./OAuthCalls.ts"
import { CustodyCipher, canSealCustody, sumRewrapResults } from "./CustodyCipher.ts"
import type {
	CustodyEncryption,
	CustodyRewrapDirection,
	CustodyRewrapResult,
} from "./CustodyCipher.ts"

const isProviderCredentialId = Schema.is(ProviderCredentialId)

export const ConnectionNetwork = Context.Reference<typeof fetch>("@checkfu/api/ConnectionNetwork", {
	defaultValue: () => fetch,
})
import { supplyOAuthGrant, suppliedOAuthSummary } from "./SuppliedOAuth.ts"
import type { SuppliedOAuthGrant, SuppliedOAuthSummary } from "./SuppliedOAuth.ts"
import type {
	CredentialAuth,
	OAuthClientId,
	ProviderCredentialProvider,
	ResourceMetadata,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import { makeVaultConnection, makeVaultMcp } from "./VaultMcp.ts"
import {
	eraseMcpProxyCredential,
	isMcpProxyPath,
	makeConnectionMcpProxy,
	sealMcpProxyTables,
} from "./ConnectionMcpProxy.ts"
import type {
	ApproveMcpProxyToolCallInput,
	ProxyMcpRequestInput,
	ProxyMcpRequestResult,
	RegisteredMcpProxyUpstreamSummary,
	RegisterMcpProxyUpstreamsInput,
} from "./ConnectionMcpProxy.ts"

const MAX_UPSTREAM_DISPATCH_BODY_BYTES = 512 * 1024

export const dispatchConnectionFetch = (
	request: Request,
	handlers: {
		readonly isProviderRegistry: boolean
		readonly providerDispatch: (request: Request) => Promise<Response>
		readonly mcpProxyDispatch: (request: Request) => Promise<Response>
		readonly machineDispatch: (request: Request) => Promise<Response>
	},
): Promise<Response> => {
	if (handlers.isProviderRegistry) {
		return handlers.providerDispatch(request)
	}
	if (
		request.headers.get(CREDENTIAL_HEADER) === null &&
		isMcpProxyPath(new URL(request.url).pathname)
	) {
		return handlers.mcpProxyDispatch(request)
	}
	return handlers.machineDispatch(request)
}

export const rewrapPlaintextVaultCustody = (
	sql: CustodySql,
	encryption: CustodyEncryption,
): CustodyRewrapResult => {
	if (!canSealCustody(encryption.cipher)) {
		return { updated: 0, skipped: 0, locked: 0 }
	}
	return sql.transaction(() => {
		const flat: CustodySql = { exec: sql.exec, transaction: (run) => run() }
		const secrets = makeSecretCustody(flat, undefined, encryption)
		const grants = makeOAuthGrantStore(flat, secrets, encryption)
		const attempts = makeOAuthAuthorizations(flat, grants, Date.now, encryption)
		return sumRewrapResults([
			secrets.rewrap("seal"),
			grants.rewrap("seal"),
			attempts.rewrap("seal"),
		])
	})
}

export const rewrapPlaintextProviderCredentials = (
	sql: CustodySql,
	encryption: CustodyEncryption,
): CustodyRewrapResult => {
	if (!canSealCustody(encryption.cipher)) {
		return { updated: 0, skipped: 0, locked: 0 }
	}
	return sql.transaction(() => {
		const flat: CustodySql = { exec: sql.exec, transaction: (run) => run() }
		const store = makeProviderCredentials(flat, fetch, Date.now, encryption)
		return store.rewrap("seal")
	})
}

export const rewrapPlaintextOAuthClients = (
	sql: CustodySql,
	encryption: CustodyEncryption,
): CustodyRewrapResult => {
	if (!canSealCustody(encryption.cipher)) {
		return { updated: 0, skipped: 0, locked: 0 }
	}
	return sql.transaction(() => {
		const flat: CustodySql = { exec: sql.exec, transaction: (run) => run() }
		return makeOAuthClients(flat, Date.now, encryption).rewrap("seal")
	})
}

export const runAttemptExpiryAlarm = (
	attempts: Pick<ReturnType<typeof makeOAuthAuthorizations>, "expire" | "nextExpiry">,
	alarms: {
		readonly getAlarm: () => Promise<number | null>
		readonly setAlarm: (scheduledTime: number | Date) => Promise<void>
	},
	onTick?: () => void,
): Effect.Effect<void> =>
	Effect.promise(async () => {
		attempts.expire()
		onTick?.()
		const due = attempts.nextExpiry()
		if (due === null) {
			return
		}
		const alarm = await alarms.getAlarm()
		if (alarm === null || alarm > due) {
			await alarms.setAlarm(due)
		}
	})

const connectionInit = Effect.gen(function* () {
	const state = yield* Cloudflare.DurableObjectState
	const ownerApi = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
	const run = Effect.runPromiseWith(yield* Effect.context<never>())
	const network = yield* ConnectionNetwork
	const allowLoopback = yield* allowLoopbackMcp
	const cipher = yield* CustodyCipher
	const github = yield* githubBaseUrl
	return { state, ownerApi, run, network, allowLoopback, cipher, github }
})

const makeConnection = connectionInit.pipe(
	Effect.map(({ state, ownerApi, run, network, allowLoopback, cipher, github }) => {
		const { storage } = state.raw
		const encryption = () => ({ cipher, scope: state.raw.id.name ?? state.raw.id.toString() })
		const sql = {
			exec: (query: string, ...bindings: ReadonlyArray<string | number | null>) =>
				storage.sql.exec(query, ...bindings),
			transaction: <A>(run: () => A) => storage.transactionSync(run),
		}
		let made: ReturnType<typeof makeSecretCustody> | undefined
		let grantsMade: ReturnType<typeof makeOAuthGrantStore> | undefined
		let vaultRewrapped = false
		const ensureVaultRewrapped = (): void => {
			if (vaultRewrapped) {
				return
			}
			rewrapPlaintextVaultCustody(sql, encryption())
			vaultRewrapped = true
		}
		const openGrants = (): ReturnType<typeof makeOAuthGrantStore> =>
			(grantsMade ??= makeOAuthGrantStore(
				sql,
				{
					read: (credentialId) => openCustody().read(credentialId),
					ended: (credentialId) => openCustody().ended(credentialId),
					locked: (credentialId) => openCustody().locked(credentialId),
				},
				encryption(),
			))
		const hasMcpProxyTables = (): boolean => {
			for (const _row of sql.exec(
				"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mcp_proxy_schema_version' LIMIT 1",
			)) {
				return true
			}
			return false
		}
		const openCustody = (): ReturnType<typeof makeSecretCustody> =>
			(made ??= makeSecretCustody(
				sql,
				{
					replaced: (credentialId) => {
						openGrants().replaced(credentialId)
						openAttempts().erased(credentialId)
					},
					erased: (credentialId) => {
						openGrants().erased(credentialId)
						openAttempts().erased(credentialId)
						if (mcpProxyMade !== undefined) {
							mcpProxyMade.erasedCredential(credentialId)
						} else if (hasMcpProxyTables()) {
							eraseMcpProxyCredential(sql, credentialId)
						}
					},
					sealed: () => {
						openGrants().sealed()
						openAttempts().sealed()
						if (mcpProxyMade !== undefined) {
							mcpProxyMade.sealed()
						} else if (hasMcpProxyTables()) {
							sealMcpProxyTables(sql)
						}
					},
				},
				encryption(),
			))
		let attemptsMade: ReturnType<typeof makeOAuthAuthorizations> | undefined
		const openAttempts = (): ReturnType<typeof makeOAuthAuthorizations> =>
			(attemptsMade ??= makeOAuthAuthorizations(sql, openGrants(), Date.now, encryption()))
		const grants = (): ReturnType<typeof makeOAuthGrantStore> => {
			ensureVaultRewrapped()
			return openGrants()
		}
		const custody = (): ReturnType<typeof makeSecretCustody> => {
			ensureVaultRewrapped()
			return openCustody()
		}
		const attempts = (): ReturnType<typeof makeOAuthAuthorizations> => {
			ensureVaultRewrapped()
			return openAttempts()
		}
		const credentialAccess = async (credentialId: string): Promise<CredentialAccess> => {
			const vaultId = state.raw.id.name
			return vaultId === undefined ? "ended" : run(ownerApi.credentialAccess(vaultId, credentialId))
		}
		const scheduleExpiry = async () => {
			const due = attempts().nextExpiry()
			if (due === null) {
				return
			}
			const alarm = await storage.getAlarm()
			if (alarm === null || alarm > due) {
				await storage.setAlarm(due)
			}
		}
		let credentialsMade: ReturnType<typeof makeOAuthCredentials> | undefined
		const credentials = () =>
			(credentialsMade ??= makeOAuthCredentials(custody(), grants(), {
				fetch: network,
				now: Date.now,
				live: async (credentialId) => (await credentialAccess(credentialId)) === "held",
				retain: (promise) => state.raw.waitUntil(promise),
				notify: async (credentialId, epoch, reason) => {
					const vaultId = state.raw.id.name
					return (
						vaultId !== undefined &&
						run(ownerApi.credentialReconnectRequired(vaultId, credentialId, epoch, reason))
					)
				},
			}))
		let ownerMade: ReturnType<typeof makeOAuthOwner> | undefined
		const changed = (credentialId?: string): void => {
			credentialsMade?.changed(credentialId)
			ownerMade?.changed(credentialId)
		}
		const owner = () =>
			(ownerMade ??= makeOAuthOwner(sql, custody(), grants(), attempts(), {
				fetch: network,
				now: Date.now,
				access: credentialAccess,
				reserve: (write) =>
					storage.transaction(async () => {
						const reserved = write()
						if (reserved) {
							await scheduleExpiry()
						}
						return reserved
					}),
				changed,
				retain: (promise) => state.raw.waitUntil(promise),
				encryption: encryption(),
			}))
		let mcpMade: ReturnType<typeof makeVaultMcp> | undefined
		const mcp = () =>
			(mcpMade ??= makeVaultMcp(custody(), network, credentials().resolve, allowLoopback))
		let mcpProxyMade: ReturnType<typeof makeConnectionMcpProxy> | undefined
		const mcpProxy = () =>
			(mcpProxyMade ??= makeConnectionMcpProxy({
				sql,
				custody: custody(),
				grants: grants(),
				credentials: credentials(),
				fetchUpstream: makeMcpNetwork(network, allowLoopback),
				allowLoopback,
				now: Date.now,
			}))
		let connectionMade: ReturnType<typeof makeVaultConnection> | undefined
		const connection = () => (connectionMade ??= makeVaultConnection(custody(), mcp(), changed))
		let machineMade: ReturnType<typeof makeMachineFetch> | undefined
		const machine = () =>
			(machineMade ??= makeMachineFetch(
				custody(),
				github === null
					? network
					: (input, init) => {
							const request = new Request(input, init)
							return network(new Request(gitHubAddress(github, request.url), request))
						},
				credentials().resolve,
			))
		let apiMade: ReturnType<typeof makeVaultApi> | undefined
		const api = () => (apiMade ??= makeVaultApi(custody(), network, credentials().resolve))
		let channelFileMade: ReturnType<typeof makeVaultChannelFile> | undefined
		const channelFile = () =>
			(channelFileMade ??= makeVaultChannelFile(custody(), network, credentials().resolve))
		let pollMade: ReturnType<typeof makeVaultCatalogPoll> | undefined
		const poll = () =>
			(pollMade ??= makeVaultCatalogPoll(custody(), network, credentials().resolve))
		let providerStore: ReturnType<typeof makeProviderCredentials> | undefined
		let providersRewrapped = false
		const openProviders = () => {
			if (state.raw.id.name !== PROVIDER_CREDENTIAL_REGISTRY) {
				throw new Error("Provider credentials require their own connection object.")
			}
			return (providerStore ??= makeProviderCredentials(sql, network, Date.now, encryption()))
		}
		const providers = () => {
			if (state.raw.id.name !== PROVIDER_CREDENTIAL_REGISTRY) {
				throw new Error("Provider credentials require their own connection object.")
			}
			if (!providersRewrapped) {
				rewrapPlaintextProviderCredentials(sql, encryption())
				providersRewrapped = true
			}
			return openProviders()
		}
		let oauthClientStore: ReturnType<typeof makeOAuthClients> | undefined
		let oauthClientsRewrapped = false
		const openOAuthClients = () => {
			if (state.raw.id.name !== OAUTH_CLIENT_REGISTRY) {
				throw new Error("OAuth clients require their own connection object.")
			}
			return (oauthClientStore ??= makeOAuthClients(sql, Date.now, encryption()))
		}
		const oauthClients = () => {
			const store = openOAuthClients()
			if (!oauthClientsRewrapped) {
				rewrapPlaintextOAuthClients(sql, encryption())
				oauthClientsRewrapped = true
			}
			return store
		}
		let callerSigningMade: ReturnType<typeof makeCallerSigning> | undefined
		const callerSigning = () => {
			if (state.raw.id.name !== CALLER_SIGNING_KEYS) {
				throw new Error("Caller signing keys require their own connection object.")
			}
			return (callerSigningMade ??= makeCallerSigning(sql, Date.now, encryption()))
		}
		let signInsMade: ReturnType<typeof makeConnectSignIns> | undefined
		const signIns = () => {
			const name = state.raw.id.name
			if (
				name === undefined ||
				name === OAUTH_CLIENT_REGISTRY ||
				name === PROVIDER_CREDENTIAL_REGISTRY ||
				name === CALLER_SIGNING_KEYS
			) {
				throw new Error("Connect sign-ins belong to a vault's connection object.")
			}
			return (signInsMade ??= makeConnectSignIns(sql, Date.now, encryption()))
		}
		const alarm: NonNullable<Cloudflare.DurableObjectShape["alarm"]> = () =>
			runAttemptExpiryAlarm(attempts(), storage, () => {
				if (mcpProxyMade !== undefined || hasMcpProxyTables()) {
					mcpProxy().pruneExpired()
				}
			})
		return Effect.succeed({
			signCallerToken: (claims: CallerClaims): Effect.Effect<string | null> =>
				Effect.promise(() => callerSigning().sign(claims)),
			callerPublicKeys: () => Effect.sync(() => callerSigning().publicKeys()),
			listProviderCredentials: (cursor: string | null, limit: number, workspaceId?: WorkspaceId) =>
				Effect.sync(() => providers().list(cursor, limit, workspaceId)),
			getProviderCredential: (id: ProviderCredentialId, workspaceId?: WorkspaceId) =>
				Effect.sync(() => providers().get(id, workspaceId)),
			createProviderCredential: (
				id: ProviderCredentialId,
				provider: ProviderCredentialProvider,
				name: string,
				metadata: ResourceMetadata,
				secret: string,
				fingerprint: string | null,
				definition: StoredProviderDefinition | null,
				workspaceId?: WorkspaceId,
			) =>
				Effect.promise(() =>
					providers().createChecked(
						id,
						provider,
						name,
						metadata,
						secret,
						fingerprint,
						definition,
						workspaceId,
					),
				),
			updateProviderCredential: (
				id: ProviderCredentialId,
				change: ProviderCredentialChange,
				workspaceId?: WorkspaceId,
			) => Effect.promise(() => providers().updateChecked(id, change, workspaceId)),
			listProviderModels: (workspaceId?: WorkspaceId) =>
				Effect.sync(() => providers().listModels(workspaceId)),
			deleteProviderCredential: (id: ProviderCredentialId, workspaceId?: WorkspaceId) =>
				Effect.sync(() => providers().remove(id, workspaceId)),
			dispatchWorkflowModel: (workspaceId: WorkspaceId, id: ProviderCredentialId, body: string) =>
				Effect.promise(async () => {
					const { response, outcome_unconfirmed, listed_price } =
						await providers().dispatchWorkflowModel(workspaceId, id, body)
					if (!response.ok) {
						await response.body?.cancel().catch(() => undefined)
						return {
							status: response.status,
							text: "",
							...(outcome_unconfirmed === true ? { outcome_unconfirmed } : {}),
						}
					}
					const read = await readBoundedBodyResult({
						body: response.body,
						contentLength: response.headers.get("content-length"),
						maximumBytes: MAX_UPSTREAM_DISPATCH_BODY_BYTES,
					})
					return read.ok
						? {
								status: 200,
								text: read.body,
								...(listed_price === undefined ? {} : { listed_price }),
							}
						: {
								status: 502,
								text: "",
								...(read.reason === "read_failed" || read.reason === "aborted"
									? { outcome_unconfirmed: true as const }
									: {}),
							}
				}),
			dispatchJudgment: (id: ProviderCredentialId, body: string) =>
				Effect.promise(async () => {
					const response = await providers().dispatchJudgment(id, body)
					if (response.status !== 200) {
						await response.body?.cancel().catch(() => undefined)
						return { status: response.status, text: "" }
					}
					const read = await readBoundedBodyResult({
						body: response.body,
						contentLength: response.headers.get("content-length"),
						maximumBytes: MAX_UPSTREAM_DISPATCH_BODY_BYTES,
					})
					return read.ok ? { status: 200, text: read.body } : { status: 502, text: "" }
				}),
			listOAuthClients: (
				workspaceId: WorkspaceId,
				cursor: string | null,
				limit: number,
				service: string | null,
			) => Effect.sync(() => oauthClients().list(workspaceId, cursor, limit, service)),
			getOAuthClient: (workspaceId: WorkspaceId, id: OAuthClientId) =>
				Effect.sync(() => oauthClients().get(workspaceId, id)),
			createOAuthClient: (
				workspaceId: WorkspaceId,
				id: OAuthClientId,
				input: OAuthClientInput,
				fingerprint: string | null,
			) => Effect.sync(() => oauthClients().create(workspaceId, id, input, fingerprint)),
			updateOAuthClient: (workspaceId: WorkspaceId, id: OAuthClientId, change: OAuthClientChange) =>
				Effect.sync(() => oauthClients().update(workspaceId, id, change)),
			deleteOAuthClient: (workspaceId: WorkspaceId, id: OAuthClientId) =>
				Effect.sync(() => oauthClients().remove(workspaceId, id)),
			oauthClientForService: (workspaceId: WorkspaceId, service: string) =>
				Effect.sync(() => oauthClients().forService(workspaceId, service)),
			beginConnectSignIn: (attempt: ConnectSignIn) => Effect.sync(() => signIns().begin(attempt)),
			takeConnectSignIn: (id: string, nonce: string) =>
				Effect.sync(() => signIns().take(id, nonce)),
			startMcpAuthorization: (request: OAuthConnectionStart) =>
				Effect.promise(() => owner().begin(request)),
			stageMcpAuthorization: (
				id: string,
				nonce: string,
				csrf: string,
				code: string | null,
				issuer: string | null,
				redirect: string,
			) =>
				Effect.promise(() =>
					code === null
						? owner().deny(id, nonce, csrf, issuer ?? undefined, redirect)
						: owner().stage(id, nonce, csrf, code, issuer ?? undefined, redirect),
				),
			confirmMcpAuthorization: (id: string, nonce: string, browser: string) =>
				Effect.promise(() => owner().confirm(id, nonce, browser)),
			mcpAuthorizationStatus: (credentialId: string) =>
				Effect.sync(() => {
					attempts().expire()
					return credentials().status(credentialId)
				}),
			alarm,
			rewrapSecrets: (direction: CustodyRewrapDirection): Effect.Effect<CustodyRewrapResult> =>
				Effect.sync(() => {
					if (state.raw.id.name === PROVIDER_CREDENTIAL_REGISTRY) {
						const result = openProviders().rewrap(direction)
						if (direction !== "open") {
							providersRewrapped = true
						}
						return result
					}
					if (state.raw.id.name === CALLER_SIGNING_KEYS) {
						return callerSigning().rewrap(direction)
					}
					if (state.raw.id.name === OAUTH_CLIENT_REGISTRY) {
						const result = openOAuthClients().rewrap(direction)
						if (direction !== "open") {
							oauthClientsRewrapped = true
						}
						return result
					}
					const result = sql.transaction(() =>
						sumRewrapResults([
							openCustody().rewrap(direction),
							openGrants().rewrap(direction),
							openAttempts().rewrap(direction),
						]),
					)
					if (direction !== "open") {
						vaultRewrapped = true
					}
					return result
				}),
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest)
				const response = yield* Effect.promise(() =>
					dispatchConnectionFetch(request, {
						isProviderRegistry: state.raw.id.name === PROVIDER_CREDENTIAL_REGISTRY,
						providerDispatch: async (incoming) => {
							const id = incoming.headers.get(CREDENTIAL_HEADER)
							const provider = incoming.headers.get(MODEL_PROVIDER_HEADER)
							return !isProviderCredentialId(id) || provider === null
								? new Response("This request cannot use a provider credential.", { status: 403 })
								: providers().dispatch(id, provider, incoming)
						},
						mcpProxyDispatch: (incoming) => mcpProxy().handleRequest(incoming),
						machineDispatch: (incoming) => machine()(incoming),
					}),
				)
				return HttpServerResponse.fromWeb(response)
			}).pipe(Effect.orDie),
			putSecret: (
				credentialId: string,
				secret: HeldSecret,
				mode: PutMode,
			): Effect.Effect<PutOutcome> =>
				Effect.promise(() => connection().put(credentialId, secret, mode)),
			putOAuthSecret: (
				credentialId: string,
				auth: CredentialAuth,
				grant: SuppliedOAuthGrant,
				mode: PutMode,
			): Effect.Effect<PutOutcome> =>
				Effect.promise(async () => {
					ensureVaultRewrapped()
					const outcome = supplyOAuthGrant(sql, credentialId, auth, grant, mode, {
						encryption: encryption(),
						replaced: (id) => openAttempts().erased(id),
					})
					if (mode === "replace" && outcome.refused === null) {
						changed(credentialId)
						await mcp().drop(credentialId)
					}
					return outcome
				}),
			oauthSummary: (credentialId: string): Effect.Effect<SuppliedOAuthSummary> =>
				Effect.sync(() => suppliedOAuthSummary(grants().read(credentialId))),
			eraseSecret: (credentialId: string): Effect.Effect<void> =>
				Effect.promise(() => connection().erase(credentialId)),
			seal: (): Effect.Effect<void> => Effect.promise(() => connection().seal()),
			toolAuthorization: (credentialId: string) =>
				Effect.sync(() => credentials().authorization(credentialId)),
			mcpList: (
				credentialId: string,
				sessionKey: string,
				url: string,
				limit: number,
				callId: string,
				expectedAuthorization?: string,
			): Effect.Effect<Schema.Json> =>
				Effect.promise(() =>
					mcp().list(credentialId, sessionKey, url, limit, callId, expectedAuthorization),
				),
			mcpCall: (
				credentialId: string,
				sessionKey: string,
				url: string,
				tool: McpToolDescriptor,
				args: Schema.JsonObject,
				callId: string,
				expectedAuthorization?: string,
				idempotencyKey?: string,
				callerToken?: string,
			): Effect.Effect<Schema.Json> =>
				Effect.promise(() =>
					mcp().call(
						credentialId,
						sessionKey,
						url,
						tool,
						args,
						callId,
						expectedAuthorization,
						idempotencyKey,
						callerToken,
					),
				),
			mcpEventRpc: (
				credentialId: string,
				url: string,
				request: McpEventRpcRequest,
				callId: string,
				expectedAuthorization: string,
			) =>
				Effect.promise(() =>
					mcp().eventRpc(credentialId, url, request, callId, expectedAuthorization),
				),
			mcpCancel: (callId: string): Effect.Effect<void> => Effect.sync(() => mcp().cancel(callId)),
			registerMcpProxyUpstreams: (
				input: RegisterMcpProxyUpstreamsInput,
			): Effect.Effect<ReadonlyArray<RegisteredMcpProxyUpstreamSummary>> =>
				Effect.sync(() => mcpProxy().registerUpstreams(input)),
			unregisterMcpProxyUpstreams: (sessionId: string): Effect.Effect<void> =>
				Effect.sync(() => mcpProxy().unregisterUpstreams(sessionId)),
			listMcpProxyUpstreams: (
				sessionId: string,
			): Effect.Effect<ReadonlyArray<RegisteredMcpProxyUpstreamSummary>> =>
				Effect.sync(() => mcpProxy().listUpstreams(sessionId)),
			approveMcpProxyToolCall: (input: ApproveMcpProxyToolCallInput): Effect.Effect<void> =>
				Effect.sync(() => mcpProxy().approveToolCall(input)),
			proxyMcpRequest: (input: ProxyMcpRequestInput): Effect.Effect<ProxyMcpRequestResult> =>
				Effect.promise(() => mcpProxy().proxyRequest(input)),
			apiCall: (
				credentialId: string,
				request: ApiRequest,
				callId: string,
				expectedAuthorization?: string,
				responseLimit?: number,
			): Effect.Effect<Schema.Json> =>
				Effect.promise(() =>
					mcp().withCall(callId, (signal) =>
						api()(credentialId, request, signal, expectedAuthorization, responseLimit),
					),
				),
			apiCallWithFixedHeaders: (
				credentialId: string,
				request: ApiRequest,
				fixedHeaders: FixedRequestHeaders,
				callId: string,
				responseLimit?: number,
			): Effect.Effect<Schema.Json> =>
				Effect.promise(() =>
					mcp().withCall(callId, (signal) =>
						api()(credentialId, request, signal, undefined, responseLimit, fixedHeaders),
					),
				),
			catalogPoll: (
				credentialId: string,
				input: VaultCatalogPollInput,
				callId: string,
				expectedAuthorization?: string,
			) =>
				Effect.promise(() =>
					mcp().withCall(callId, (signal) =>
						poll()(credentialId, input, signal, expectedAuthorization),
					),
				),
			downloadChannelFile: (
				callId: string,
				credentialId: string,
				authorization: string,
				source: ChannelImageSource,
				file: ChannelImageRequest,
			) =>
				Effect.promise(() =>
					mcp().withCall(callId, (signal) =>
						channelFile()(credentialId, authorization, source, file, signal),
					),
				),
		})
	}),
)

type ConnectionShape = Effect.Success<Effect.Success<typeof makeConnection>>
export class Connection extends Cloudflare.DurableObject<Connection, ConnectionShape>()(
	"Connection",
) {}
export const ConnectionLive = Connection.make(makeConnection)
