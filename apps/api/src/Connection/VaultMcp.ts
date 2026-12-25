import type * as Schema from "effect/Schema"
import type { McpCaller, McpPeer } from "@checkfu/pi/mcp-client"
import {
	MAX_MCP_RESPONSE_BYTES,
	MCP_CREDENTIAL_EMPTY,
	MCP_CREDENTIAL_ENDED,
	mcpCallScope,
	unconfirmedMcp,
} from "@checkfu/pi/mcp"
import type {
	McpCallOutcome,
	McpCallScope,
	McpContinuation,
	McpExit,
	McpListOutcome,
	McpToolDescriptor,
} from "@checkfu/pi/mcp"
import {
	credentialBinding,
	matchesBinding,
	sendHeaders,
	sentSecrets,
} from "@checkfu/sdk/CredentialTarget"
import { CREDENTIAL_LOCKED_MESSAGE } from "./CustodyCipher.ts"
import { makeMcpNetwork, mcpAddressAllowed } from "./McpDestination.ts"
import { sendMcpEventRpc } from "./McpEventRpc.ts"
import type { McpEventRpcRequest, McpEventRpcResult } from "./McpEventRpc.ts"
import { scrubValue } from "./Scrub.ts"
import type { HeldSecret, PutMode, PutOutcome, SecretCustody } from "./SecretCustody.ts"
import { APPROVAL_AUTHORIZATION_CHANGED } from "./CredentialResolver.ts"
import type { CredentialResolver } from "./CredentialResolver.ts"

const MAX_VAULT_MCP_CLIENTS = 128

export const VAULT_MCP_IDLE_MS = 15 * 60 * 1000

const MAX_EARLY_CANCELS = 256

export const makeVaultMcp = (
	custody: Pick<SecretCustody, "read" | "ended"> & {
		readonly locked?: (credentialId: string) => boolean
	},
	fetchFn?: typeof fetch,
	resolve?: CredentialResolver,
	allowLoopback = false,
) => {
	let caller: McpCaller | undefined
	const loaded = async (): Promise<McpCaller> => {
		const { makeMcpCaller } = await import("@checkfu/pi/mcp-client")
		caller ??= makeMcpCaller({
			capacity: MAX_VAULT_MCP_CLIENTS,
			idleMs: VAULT_MCP_IDLE_MS,
			...(fetchFn === undefined ? {} : { fetch: makeMcpNetwork(fetchFn, allowLoopback) }),
		})
		return caller
	}
	const running = new Map<string, AbortController>()
	const early = new Set<string>()
	const withCall = async <A>(
		callId: string,
		perform: (signal: AbortSignal) => Promise<A>,
	): Promise<A> => {
		const abort = new AbortController()
		if (early.delete(callId)) {
			abort.abort()
		}
		running.set(callId, abort)
		try {
			return await perform(abort.signal)
		} finally {
			if (running.get(callId) === abort) {
				running.delete(callId)
			}
		}
	}

	const exitOf =
		(credentialId: string, expectedAuthorization?: string): McpExit =>
		async (url, scope) => {
			if (expectedAuthorization !== undefined && resolve === undefined) {
				return { refused: APPROVAL_AUTHORIZATION_CHANGED, kind: "authentication" }
			}
			const lease = await resolve?.(credentialId, url, scope.signal, expectedAuthorization)
			if (lease !== undefined && "refused" in lease) {
				return lease
			}
			const held = lease?.held ?? custody.read(credentialId)
			if (held === null) {
				return {
					refused: custody.ended(credentialId)
						? MCP_CREDENTIAL_ENDED
						: custody.locked?.(credentialId) === true
							? CREDENTIAL_LOCKED_MESSAGE
							: MCP_CREDENTIAL_EMPTY,
					kind: "authentication",
				}
			}
			const binding = credentialBinding(held.auth)
			if (!matchesBinding(binding, url)) {
				return { refused: "This credential is not for this address.", kind: "authentication" }
			}
			if (
				binding.send.type === "path_prefix" ||
				binding.send.type === "query" ||
				binding.send.type === "jwt_bearer" ||
				binding.send.type === "client_credentials"
			) {
				return {
					refused: "This credential is configured for API requests.",
					kind: "authentication",
				}
			}
			return {
				headers: sendHeaders(binding.send, held.token),
				secrets: sentSecrets(binding.send, held.token),
				valid:
					lease?.valid ??
					(() => {
						const current = custody.read(credentialId)
						return (
							current !== null &&
							current.token === held.token &&
							JSON.stringify(current.auth) === JSON.stringify(held.auth)
						)
					}),
				...(lease?.rejected === undefined ? {} : { rejected: lease.rejected }),
			}
		}

	const answered = async (
		credentialId: string,
		sessionKey: string,
		url: string,
		limit: number,
		callId: string,
		ask: (
			client: McpCaller,
			key: string,
			peer: McpPeer,
			scope: McpCallScope,
		) => Promise<McpListOutcome | McpCallOutcome>,
		expectedAuthorization?: string,
		idempotencyKey?: string,
		callerToken?: string,
		views?: boolean,
	): Promise<Schema.Json> =>
		withCall(callId, async (signal) => {
			const exit = exitOf(credentialId, expectedAuthorization)
			const scope = mcpCallScope(0, limit, signal, idempotencyKey, callerToken)
			let outcome: McpListOutcome | McpCallOutcome
			try {
				const refusal = await exit(URL.canParse(url) ? new URL(url).href : url, scope)
				outcome =
					"refused" in refusal
						? { ok: false, kind: refusal.kind, message: refusal.refused }
						: await ask(
								await loaded(),
								`${sessionKey}\n${credentialId}\n${url}\n${expectedAuthorization ?? ""}`,
								{ url, exit, ...(views === true ? { views } : {}) },
								scope,
							)
			} catch {
				const failure = {
					ok: false as const,
					kind: "connection" as const,
					message: "The MCP server request could not be completed.",
				}
				outcome = scope.dispatch.attempted ? unconfirmedMcp(failure) : failure
			}
			const held = custody.read(credentialId)
			return scrubValue([...scope.sent, ...(held === null ? [] : [held.token])])(outcome)
		})

	const eventRpc = (
		credentialId: string,
		url: string,
		request: McpEventRpcRequest,
		callId: string,
		expectedAuthorization: string,
	): Promise<McpEventRpcResult> =>
		withCall(callId, async (signal) => {
			const address = URL.parse(url)
			if (address === null || !mcpAddressAllowed(address.href, allowLoopback) || signal.aborted) {
				return { status: "refused" }
			}
			const scope = mcpCallScope(0, MAX_MCP_RESPONSE_BYTES, signal)
			const credential = await exitOf(credentialId, expectedAuthorization)(address.href, scope)
			if ("refused" in credential || credential.valid === undefined) {
				return { status: "refused" }
			}
			const network = makeMcpNetwork(fetchFn ?? fetch, allowLoopback, 0)
			const reply = await sendMcpEventRpc(
				address,
				request,
				{ headers: credential.headers, valid: credential.valid },
				signal,
				async (input, init) => {
					const response = await network(input, init)
					if (response.status === 401) {
						credential.rejected?.()
					}
					return response
				},
			)
			if (reply.status !== "received") {
				return reply
			}
			const delivery = request.params?.delivery
			const signingSecret =
				typeof delivery === "object" &&
				delivery !== null &&
				"secret" in delivery &&
				typeof delivery.secret === "string"
					? [delivery.secret]
					: []
			return {
				status: "received",
				message: scrubValue([...credential.secrets, ...signingSecret])(reply.message),
			}
		})

	return {
		withCall,
		eventRpc,
		list: (
			credentialId: string,
			sessionKey: string,
			url: string,
			limit: number,
			callId: string,
			expectedAuthorization?: string,
			views?: boolean,
		): Promise<Schema.Json> =>
			answered(
				credentialId,
				sessionKey,
				url,
				limit,
				callId,
				(client, key, peer, scope) => client.list(key, peer, scope),
				expectedAuthorization,
				undefined,
				undefined,
				views,
			),
		call: (
			credentialId: string,
			sessionKey: string,
			url: string,
			tool: McpToolDescriptor,
			args: Schema.JsonObject,
			callId: string,
			expectedAuthorization?: string,
			idempotencyKey?: string,
			callerToken?: string,
			continuation?: McpContinuation,
			views?: boolean,
		): Promise<Schema.Json> =>
			answered(
				credentialId,
				sessionKey,
				url,
				MAX_MCP_RESPONSE_BYTES,
				callId,
				(client, key, peer, scope) => client.call(key, peer, scope, tool, args, continuation),
				expectedAuthorization,
				idempotencyKey,
				callerToken,
				views,
			),
		cancel: (callId: string): void => {
			const abort = running.get(callId)
			if (abort !== undefined) {
				abort.abort()
				return
			}
			early.add(callId)
			if (early.size > MAX_EARLY_CANCELS) {
				const [oldest] = early
				if (oldest !== undefined) {
					early.delete(oldest)
				}
			}
		},
		drop: async (credentialId?: string): Promise<void> => {
			await caller?.drop((key) => credentialId === undefined || key.split("\n")[1] === credentialId)
		},
	}
}

export type VaultMcp = ReturnType<typeof makeVaultMcp>

export const makeVaultConnection = (
	custody: SecretCustody,
	mcp: VaultMcp,
	changed?: (credentialId?: string) => void,
) => ({
	put: async (credentialId: string, secret: HeldSecret, mode: PutMode): Promise<PutOutcome> => {
		const outcome = custody.put(credentialId, secret, mode)
		if (mode === "replace" && outcome.refused === null) {
			changed?.(credentialId)
			await mcp.drop(credentialId)
		}
		return outcome
	},
	erase: async (credentialId: string): Promise<void> => {
		custody.erase(credentialId)
		changed?.(credentialId)
		await mcp.drop(credentialId)
	},
	seal: async (): Promise<void> => {
		custody.seal()
		changed?.()
		await mcp.drop()
	},
})
