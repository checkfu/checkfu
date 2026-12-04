import {
	MAX_MCP_SERVERS,
	McpServerBinding,
	mcpHostAllowed,
	openApiToolsets,
} from "@checkfu/domain/Mcp/McpServers"
import type { AgentTool, OpenApiToolset } from "@checkfu/domain/Mcp/McpServers"
import type { Extension } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import type { CredentialAccess } from "../Api.ts"
import { APPROVAL_AUTHORIZATION_CHANGED } from "../Connection/CredentialResolver.ts"
import type { ToolAuthorization } from "../Connection/CredentialResolver.ts"
import {
	API_CALL_TIMEOUT_MS,
	ApiAnswer,
	fetchAnswer,
	outcomeOf,
	uncertainApiAnswer,
} from "../OpenApi/OpenApiCall.ts"
import type { ApiRequest } from "../OpenApi/OpenApiCall.ts"
import { buildRequest } from "../OpenApi/OpenApiRequest.ts"
import {
	MAX_TOOL_LIST_BYTES,
	cacheableTools,
	mcpExtension,
	mcpRegistry,
	mcpToolDeclaration,
	withinCatalog,
} from "./PiMcp.ts"
import type { McpDispatch, McpRegistry, McpResultWorkspace } from "./PiMcp.ts"
import type { McpCaller, McpPeer } from "./PiMcpCaller.ts"
import {
	MAX_MCP_RESPONSE_BYTES,
	MCP_CALL_TIMEOUT_MS,
	MCP_CREDENTIAL_EMPTY,
	MCP_CREDENTIAL_ENDED,
	McpCallOutcome,
	McpListOutcome,
	McpToolDescriptors,
	NO_CREDENTIAL,
	mcpCallScope,
	withMcpDeadline,
} from "./PiMcpTypes.ts"
import type { McpFailure, McpToolDescriptor } from "./PiMcpTypes.ts"
import { MCP_TURN_KEY } from "./PiTurn.ts"
import { McpTurn } from "../Harness/TurnContract.ts"

const MCP_DISCOVERY_RETRY_MS = 300_000
const MCP_SLOW_FAILURE_MS = 5000

const Brought = Schema.Struct({ turn: Schema.Finite, admittedAt: Schema.Finite, ...McpTurn.fields })
const broughtJson = Schema.fromJsonString(Brought)
const encodeBrought = Schema.encodeSync(broughtJson)
const decodeBrought = Schema.decodeOption(broughtJson)
const catalogKey = (server: string) => `mcp-catalog:${server}`
export const McpCatalogEntry = Schema.Struct({
	binding: McpServerBinding,
	turn: Schema.Finite,
	checkedAt: Schema.Finite,
	generation: Schema.optionalKey(Schema.NullOr(Schema.String)),
	catalog: Schema.Union([
		Schema.Struct({ status: Schema.Literal("listed"), tools: McpToolDescriptors }),
		Schema.Struct({
			status: Schema.Literal("unavailable"),
			reason: Schema.String,
			retryAt: Schema.NullOr(Schema.Finite),
		}),
	]),
})
const catalogJson = Schema.fromJsonString(McpCatalogEntry)
const encodeCatalog = Schema.encodeSync(catalogJson)
const decodeCatalog = Schema.decodeOption(catalogJson)
const sameBinding = (a: McpServerBinding, b: McpServerBinding) =>
	a.name === b.name &&
	a.url === b.url &&
	a.vault_id === b.vault_id &&
	a.credential_id === b.credential_id

export interface SessionKv {
	readonly get: (key: string) => string | undefined
	readonly put: (key: string, value: string) => void
}

const INTERRUPTED: McpFailure = {
	ok: false,
	message: "The turn was interrupted before this call finished.",
	interrupted: true,
}

export interface SessionVaults {
	readonly authorization?: (
		vaultId: string,
		credentialId: string,
		signal: AbortSignal | undefined,
	) => Promise<string | null>
	readonly list: (
		vaultId: string,
		credentialId: string,
		url: string,
		limit: number,
		signal: AbortSignal | undefined,
		expectedAuthorization?: string,
	) => Promise<McpListOutcome>
	readonly call: (
		vaultId: string,
		credentialId: string,
		url: string,
		tool: McpToolDescriptor,
		args: Schema.JsonObject,
		signal: AbortSignal | undefined,
		expectedAuthorization?: string,
	) => Promise<McpCallOutcome>
	readonly api: (
		vaultId: string,
		credentialId: string,
		request: ApiRequest,
		signal: AbortSignal | undefined,
		expectedAuthorization?: string,
	) => Promise<ApiAnswer | McpFailure>
}

export interface VaultMcpRemote {
	readonly toolAuthorization?: (credentialId: string) => Promise<string | null>
	readonly mcpList: (
		credentialId: string,
		sessionKey: string,
		url: string,
		limit: number,
		callId: string,
		expectedAuthorization?: string,
	) => Promise<Schema.Json>
	readonly mcpCall: (
		credentialId: string,
		sessionKey: string,
		url: string,
		tool: McpToolDescriptor,
		args: Schema.JsonObject,
		callId: string,
		expectedAuthorization?: string,
	) => Promise<Schema.Json>
	readonly mcpCancel: (callId: string) => Promise<void>
	readonly apiCall: (
		credentialId: string,
		request: ApiRequest,
		callId: string,
		expectedAuthorization?: string,
	) => Promise<Schema.Json>
}

const authorizationArgs = (generation?: string): [] | [string] =>
	generation === undefined ? [] : [generation]
const decodeList = Schema.decodeUnknownOption(McpListOutcome)
const decodeCall = Schema.decodeUnknownOption(McpCallOutcome)
const decodeAnswer = Schema.decodeUnknownOption(ApiAnswer)
const unreadable = (): McpFailure => ({
	ok: false,
	message: "The MCP server's answer could not be returned.",
})
const unreached = (): McpFailure => ({
	ok: false,
	message: "The MCP server's connection could not be reached.",
})

export const vaultsOver = (
	remote: (vaultId: string) => VaultMcpRemote,
	sessionKey: string,
	authorize: (
		vaultId: string,
		credentialId: string,
		signal: AbortSignal | undefined,
	) => Promise<CredentialAccess>,
): SessionVaults => {
	const asked = async <A>(
		vaultId: string,
		credentialId: string,
		signal: AbortSignal | undefined,
		decode: (answer: Schema.Json) => Option.Option<A>,
		ask: (vault: VaultMcpRemote, callId: string) => Promise<Schema.Json>,
		{
			responseFailure,
			reportCredentialEnd,
		}: { readonly responseFailure?: McpFailure; readonly reportCredentialEnd?: true } = {},
	): Promise<A | McpFailure> => {
		const { promise: gaveUp, resolve } = Promise.withResolvers<McpFailure>()
		let cancel: (() => void) | undefined
		const giveUp = () => {
			cancel?.()
			resolve(INTERRUPTED)
		}
		const perform = async (): Promise<A | McpFailure> => {
			const access = await authorize(vaultId, credentialId, signal)
			if (signal?.aborted === true) {
				return INTERRUPTED
			}
			if (access !== "held") {
				return {
					ok: false,
					message: access === "empty" ? MCP_CREDENTIAL_EMPTY : MCP_CREDENTIAL_ENDED,
					...(reportCredentialEnd === true && access === "ended" ? { credentialEnded: true } : {}),
				}
			}
			const vault = remote(vaultId)
			const callId = crypto.randomUUID()
			cancel = () => {
				vault.mcpCancel(callId).catch(() => undefined)
			}
			return Option.getOrElse(
				decode(await ask(vault, callId)),
				() => responseFailure ?? unreadable(),
			)
		}
		if (signal?.aborted === true) {
			return INTERRUPTED
		}
		signal?.addEventListener("abort", giveUp, { once: true })
		try {
			return await Promise.race([perform().catch(() => responseFailure ?? unreached()), gaveUp])
		} finally {
			signal?.removeEventListener("abort", giveUp)
		}
	}
	return {
		authorization: async (vaultId, credentialId, signal) => {
			try {
				if (signal?.aborted) {
					return null
				}
				const vault = remote(vaultId)
				if (
					vault.toolAuthorization === undefined ||
					(await authorize(vaultId, credentialId, signal)) !== "held" ||
					signal?.aborted
				) {
					return null
				}
				return await vault.toolAuthorization(credentialId)
			} catch {
				return null
			}
		},
		list: (vaultId, credentialId, url, limit, signal, expectedAuthorization) =>
			asked(
				vaultId,
				credentialId,
				signal,
				decodeList,
				(vault, callId) =>
					vault.mcpList(
						credentialId,
						sessionKey,
						url,
						limit,
						callId,
						...authorizationArgs(expectedAuthorization),
					),
				{ reportCredentialEnd: true },
			),
		call: (vaultId, credentialId, url, tool, args, signal, expectedAuthorization) =>
			asked(vaultId, credentialId, signal, decodeCall, (vault, callId) =>
				vault.mcpCall(
					credentialId,
					sessionKey,
					url,
					tool,
					args,
					callId,
					...authorizationArgs(expectedAuthorization),
				),
			),
		api: (vaultId, credentialId, request, signal, expectedAuthorization) =>
			asked(
				vaultId,
				credentialId,
				signal,
				decodeAnswer,
				(vault, callId) =>
					vault.apiCall(credentialId, request, callId, ...authorizationArgs(expectedAuthorization)),
				{
					responseFailure: uncertainApiAnswer(
						request.method,
						"The API response could not be read.",
					),
				},
			),
	}
}

export const makeSessionMcp = (options: {
	readonly kv: SessionKv
	readonly vaults: SessionVaults
	readonly admittedTurn: () => number
	readonly agentTools: () => ReadonlyArray<AgentTool>
	readonly fetch?: typeof fetch
	readonly now?: () => number
	readonly listTimeoutMs?: number
}) => {
	const { kv, now = Date.now } = options
	const pending = new Map<
		string,
		{
			readonly request: Promise<void>
			readonly admission: string
			readonly signal: AbortSignal | undefined
		}
	>()

	const brought = (): typeof Brought.Type | undefined =>
		Option.getOrUndefined(Option.flatMap(Option.fromNullishOr(kv.get(MCP_TURN_KEY)), decodeBrought))
	const current = (): McpTurn => brought() ?? { servers: [], networking: null }

	const refusal = (
		binding: McpServerBinding,
		turn: number,
		signal: AbortSignal | undefined,
	): string | undefined => {
		const selected = current()
		if (
			options.admittedTurn() !== turn ||
			!selected.servers.some((server) => sameBinding(server, binding))
		) {
			return "This turn is no longer the session's current one, so the request was not sent."
		}
		const { host } = new URL(binding.url)
		if (!mcpHostAllowed(selected.networking, host)) {
			return `The environment's network rules do not allow MCP server "${binding.name}" (${host}).`
		}
		return signal?.aborted === true
			? "The turn was interrupted before this request was sent."
			: undefined
	}

	let local: McpCaller | undefined
	const loaded = async (): Promise<McpCaller> => {
		const { makeMcpCaller } = await import("./PiMcpCaller.ts")
		local ??= makeMcpCaller({
			capacity: MAX_MCP_SERVERS,
			...(options.fetch === undefined ? {} : { fetch: options.fetch }),
		})
		return local
	}
	const peerOf = (binding: McpServerBinding): McpPeer => ({
		url: binding.url,
		exit: (_url, scope) => {
			const refused = refusal(binding, scope.turn, scope.signal)
			return refused === undefined ? NO_CREDENTIAL : { refused }
		},
	})

	const apiOf = (binding: McpServerBinding): OpenApiToolset | undefined =>
		openApiToolsets(options.agentTools()).find(
			(toolset) => toolset.name === binding.name && toolset.base_url === binding.url,
		)

	const catalogOf = (binding: McpServerBinding): typeof McpCatalogEntry.Type | undefined => {
		const text = kv.get(catalogKey(binding.name))
		if (text === undefined) {
			return undefined
		}
		const saved = Option.getOrUndefined(decodeCatalog(text))
		return saved !== undefined && sameBinding(binding, saved.binding) ? saved : undefined
	}

	const listed = async (
		binding: McpServerBinding,
		turn: number,
		signal: AbortSignal | undefined,
		generation: string | undefined,
	): Promise<McpListOutcome> => {
		if (binding.credential_id === null) {
			const scope = mcpCallScope(turn, MAX_TOOL_LIST_BYTES, signal)
			return (await loaded()).list(binding.name, peerOf(binding), scope)
		}
		const { vault_id, credential_id, url } = binding
		return vault_id === null
			? { ok: false, message: MCP_CREDENTIAL_ENDED }
			: withMcpDeadline(
					(deadline) =>
						options.vaults.list(
							vault_id,
							credential_id,
							url,
							MAX_TOOL_LIST_BYTES,
							deadline,
							...authorizationArgs(generation),
						),
					signal,
					options.listTimeoutMs,
				)
	}

	const list = async (
		binding: McpServerBinding,
		turn: number,
		admission: string,
		signal: AbortSignal | undefined,
	): Promise<void> => {
		const refused = refusal(binding, turn, signal)
		const started = now()
		const { vault_id, credential_id } = binding
		const authorization = options.vaults.authorization
		const generation =
			refused === undefined &&
			vault_id !== null &&
			credential_id !== null &&
			authorization !== undefined
				? await withMcpDeadline(
						(deadline) => authorization(vault_id, credential_id, deadline),
						signal,
					)
				: null
		const active = () =>
			!signal?.aborted && options.admittedTurn() === turn && kv.get(MCP_TURN_KEY) === admission
		if (!active()) {
			return
		}
		const currentGeneration = typeof generation === "string" ? generation : undefined
		const cached = catalogOf(binding)
		const fresh =
			refused === undefined &&
			cached?.catalog.status === "listed" &&
			started < cached.checkedAt + MCP_DISCOVERY_RETRY_MS
		if (fresh && currentGeneration !== undefined && cached.generation === currentGeneration) {
			kv.put(catalogKey(binding.name), encodeCatalog({ ...cached, turn }))
			return
		}
		const outcome: McpListOutcome =
			refused !== undefined
				? { ok: false as const, message: refused }
				: apiOf(binding) === undefined
					? await listed(binding, turn, signal, currentGeneration)
					: { ok: true as const, tools: [] }
		if (!active()) {
			return
		}
		// Retain names within the original catalog lifetime so the Vault can explain a known refusal.
		if (
			fresh &&
			currentGeneration === undefined &&
			!outcome.ok &&
			outcome.credentialEnded === true
		) {
			kv.put(catalogKey(binding.name), encodeCatalog({ ...cached, turn }))
			return
		}
		const kept = cacheableTools(outcome)
		const finished = now()
		const slow = refused === undefined && finished - started >= MCP_SLOW_FAILURE_MS
		const catalog: (typeof McpCatalogEntry.Type)["catalog"] =
			"tools" in kept
				? { status: "listed", tools: kept.tools }
				: {
						status: "unavailable",
						reason: kept.unavailable,
						retryAt: kept.retry ? finished + (slow ? MCP_DISCOVERY_RETRY_MS : 0) : null,
					}
		kv.put(
			catalogKey(binding.name),
			encodeCatalog({
				binding,
				turn,
				checkedAt: finished,
				catalog,
				...(credential_id === null ? {} : { generation: currentGeneration ?? null }),
			}),
		)
	}

	const listOnce = async (
		binding: McpServerBinding,
		turn: typeof Brought.Type,
		admission: string,
		signal?: AbortSignal,
	): Promise<void> => {
		if (
			signal?.aborted === true ||
			options.admittedTurn() !== turn.turn ||
			kv.get(MCP_TURN_KEY) !== admission ||
			!needsListing(binding, turn)
		) {
			return
		}
		const previous = pending.get(binding.name)
		if (previous?.admission === admission && !previous.signal?.aborted) {
			const interrupted = Promise.withResolvers<void>()
			const leave = () => interrupted.resolve()
			signal?.addEventListener("abort", leave, { once: true })
			try {
				await Promise.race([previous.request, interrupted.promise])
			} finally {
				signal?.removeEventListener("abort", leave)
			}
			if (previous.signal?.aborted && !signal?.aborted) {
				await listOnce(binding, turn, admission, signal)
			}
			return
		}
		const request = list(binding, turn.turn, admission, signal)
		pending.set(binding.name, { request, admission, signal })
		try {
			await request
		} finally {
			if (pending.get(binding.name)?.request === request) {
				pending.delete(binding.name)
			}
		}
	}

	const needsListing = (binding: McpServerBinding, turn: typeof Brought.Type): boolean => {
		if (apiOf(binding) !== undefined && binding.credential_id === null) {
			return false
		}
		const entry = catalogOf(binding)
		if (entry === undefined) {
			return true
		}
		if (entry.turn === turn.turn) {
			return false
		}
		if (
			binding.credential_id !== null &&
			entry.catalog.status === "listed" &&
			entry.generation !== null
		) {
			return true
		}
		const retryAt = entry.catalog.status === "unavailable" ? entry.catalog.retryAt : null
		return turn.admittedAt >= (retryAt ?? entry.checkedAt + MCP_DISCOVERY_RETRY_MS)
	}

	const authorizationOf = (binding: McpServerBinding): ToolAuthorization | null | undefined => {
		const { vault_id, credential_id, url } = binding
		if (credential_id === null) {
			return undefined
		}
		const generation = catalogOf(binding)?.generation
		return vault_id === null || typeof generation !== "string"
			? null
			: { vaultId: vault_id, credentialId: credential_id, url, generation }
	}

	const servers = (declared: ReadonlyArray<AgentTool>) =>
		withinCatalog(
			current().servers.map((binding) => {
				const api = apiOf(binding)
				const authorization = authorizationOf(binding)
				return {
					binding,
					...(authorization === undefined ? {} : { authorization }),
					kind: api === undefined ? "MCP server" : "HTTP API",
					tools:
						api !== undefined
							? {
									status: "listed" as const,
									tools: api.operations.map((operation) => ({
										name: operation.name,
										description: operation.description,
										inputSchema: operation.input_schema,
										...(operation.output_schema === undefined
											? {}
											: { outputSchema: operation.output_schema }),
									})),
								}
							: (catalogOf(binding)?.catalog ?? {
									status: "unavailable" as const,
									reason: "it has not been reached yet",
								}),
				}
			}),
			declared,
		)

	const declared = options.agentTools()
	let registry: McpRegistry = mcpRegistry(servers(declared), declared)

	const send = options.fetch ?? fetch

	const callApi = async (
		toolset: OpenApiToolset,
		binding: McpServerBinding,
		tool: McpToolDescriptor,
		args: Schema.JsonObject,
		signal: AbortSignal | undefined,
		generation: string | undefined,
	): Promise<McpCallOutcome> => {
		const operation = toolset.operations.find((declared) => declared.name === tool.name)
		if (operation === undefined) {
			return { ok: false, message: `${tool.name} is not an operation of ${toolset.name}.` }
		}
		const built = Effect.runSync(Effect.result(buildRequest(operation, args, toolset.base_url)))
		if (Result.isFailure(built)) {
			return { ok: false, message: built.failure.message }
		}
		const request: ApiRequest = {
			...built.success,
			headers: built.success.headers.map(([name, value]) => [name, value] as const),
		}
		const { vault_id, credential_id } = binding
		const timedOut = uncertainApiAnswer(
			request.method,
			`The API did not answer within ${API_CALL_TIMEOUT_MS / 1000} seconds.`,
		)
		const answer =
			credential_id === null
				? await withMcpDeadline(
						(deadline) => fetchAnswer(send, request, deadline),
						signal,
						API_CALL_TIMEOUT_MS,
						timedOut,
					)
				: vault_id === null
					? { ok: false as const, message: MCP_CREDENTIAL_ENDED }
					: await withMcpDeadline(
							(deadline) =>
								options.vaults.api(
									vault_id,
									credential_id,
									request,
									deadline,
									...authorizationArgs(generation),
								),
							signal,
							API_CALL_TIMEOUT_MS,
							timedOut,
						)
		return answer.ok ? outcomeOf(operation, answer) : answer
	}

	const dispatch: McpDispatch = async (binding, tool, args, signal, authorization) => {
		const turn = options.admittedTurn()
		const refused = refusal(binding, turn, signal)
		if (refused !== undefined) {
			return { ok: false, message: refused }
		}
		if (
			authorization === null ||
			(authorization !== undefined &&
				(authorization.vaultId !== binding.vault_id ||
					authorization.credentialId !== binding.credential_id ||
					authorization.url !== binding.url))
		) {
			return { ok: false, message: APPROVAL_AUTHORIZATION_CHANGED }
		}
		const generation = authorization?.generation
		const toolset = apiOf(binding)
		if (toolset !== undefined) {
			return callApi(toolset, binding, tool, args, signal, generation)
		}
		if (binding.credential_id === null) {
			const scope = mcpCallScope(turn, MAX_MCP_RESPONSE_BYTES, signal)
			return (await loaded()).call(binding.name, peerOf(binding), scope, tool, args)
		}
		const { vault_id, credential_id, url } = binding
		return vault_id === null
			? { ok: false, message: MCP_CREDENTIAL_ENDED }
			: withMcpDeadline(
					(deadline) =>
						options.vaults.call(
							vault_id,
							credential_id,
							url,
							tool,
							args,
							deadline,
							...authorizationArgs(generation),
						),
					signal,
					MCP_CALL_TIMEOUT_MS,
				)
	}

	const refresh = () => {
		const declared = options.agentTools()
		const kept = servers(declared)
		registry = mcpRegistry(kept, declared)
		return kept
	}

	return {
		managedTools: () => {
			const httpServers = new Set(
				refresh()
					.filter(({ kind }) => kind === "HTTP API")
					.map(({ binding }) => binding.name),
			)
			return Array.from(
				registry.byName,
				([name, { binding, tool, names, permission, authorization }]) => ({
					name,
					server: binding.name,
					publicName: names.public,
					permission,
					...(authorization === undefined ? {} : { authorization }),
					...mcpToolDeclaration(tool),
					...(httpServers.has(binding.name) ? { structuredOutputOptional: true as const } : {}),
					execute: (
						args: Schema.JsonObject,
						signal: AbortSignal,
						approved?: ToolAuthorization | null,
					) => dispatch(binding, tool, args, signal, approved),
				}),
			)
		},
		extensions: (workspace?: McpResultWorkspace): ReadonlyArray<Extension> => {
			const kept = refresh()
			return kept.map(({ binding, tools, kind }) =>
				mcpExtension(binding, tools, registry, dispatch, kind, workspace),
			)
		},
		toolOf: (name: string) => registry.toolOf(name),
		publish: (turn: number, mcp: McpTurn): boolean => {
			const kept = brought()
			if (kept !== undefined && kept.turn > turn) {
				return false
			}
			const admittedAt = kept?.turn === turn ? kept.admittedAt : now()
			const text = encodeBrought({ turn, admittedAt, ...mcp })
			if (kv.get(MCP_TURN_KEY) !== text) {
				kv.put(MCP_TURN_KEY, text)
			}
			return true
		},
		undiscovered: (): boolean => {
			const kept = brought()
			return kept?.servers.some((binding) => needsListing(binding, kept)) ?? false
		},
		discover: async (turn: number, signal?: AbortSignal): Promise<void> => {
			const kept = brought()
			if (kept === undefined || kept.turn !== turn) {
				return
			}
			const admission = encodeBrought(kept)
			await Promise.all(kept.servers.map((binding) => listOnce(binding, kept, admission, signal)))
		},
	}
}

export type SessionMcp = ReturnType<typeof makeSessionMcp>
