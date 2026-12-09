import { providers } from "@checkfu/integrations/providers"
import { BEARER_SEND, TOKEN_PLACEHOLDER } from "@checkfu/sdk/CredentialTarget"
import { encodeResourceMetadata, mergeResourceMetadata } from "@checkfu/domain/ResourceMetadata"
import {
	DEFAULT_WORKSPACE_ID,
	isDecisionCredentialProvider,
	ProviderCredential,
	ResourceMetadata,
} from "@checkfu/sdk/Schemas"
import type {
	CredentialSecret,
	ProviderCredentialId,
	ProviderCredentialProvider,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import {
	CREDENTIAL_LOCKED_MESSAGE,
	defaultCustodyEncryption,
	rewrapCustodyValue,
} from "./CustodyCipher.ts"
import type {
	CustodyEncryption,
	CustodyRewrapDirection,
	CustodyRewrapResult,
} from "./CustodyCipher.ts"
import { makeCredentialedFetch } from "./MachineFetch.ts"
import type { CustodySql, HeldSecret } from "./SecretCustody.ts"
import { storedJudgmentRequest } from "../Judgment/StoredJudgmentRequest.ts"

type InferenceRoute = {
	readonly base_url: string
	readonly send: { readonly header: string; readonly value: string }
}

interface ProviderDispatch {
	readonly response: Response
	readonly outcome_unconfirmed?: true
}

const inferenceRoute = ({ base_url, send }: InferenceRoute, path: string) => ({
	url: base_url + path,
	send: {
		type: "header" as const,
		name: send.header,
		value: send.value.replace("{key}", TOKEN_PLACEHOLDER),
	},
})

const openRouterChat = inferenceRoute(
	providers.openrouter.routes["openai-completions"],
	"/chat/completions",
)

const routes = {
	openai: [inferenceRoute(providers.openai.routes["openai-responses"], "/responses")],
	deepseek: [inferenceRoute(providers.deepseek.routes["anthropic-messages"], "/v1/messages")],
	anthropic: [
		inferenceRoute(providers.anthropic.routes["anthropic-messages"], "/v1/messages"),
		inferenceRoute(providers.anthropic.routes["anthropic-messages"], "/v1/messages?beta=true"),
	],
	openrouter: [
		inferenceRoute(providers.openrouter.routes["openai-responses"], "/responses"),
		inferenceRoute(providers.openrouter.routes["anthropic-messages"], "/v1/messages"),
		inferenceRoute(providers.openrouter.routes["anthropic-messages"], "/v1/messages?beta=true"),
		openRouterChat,
	],
	typesafe: [],
} as const satisfies Record<
	ProviderCredentialProvider,
	ReadonlyArray<ReturnType<typeof inferenceRoute>>
>

const inferenceHeaders = [
	"accept",
	"content-type",
	"anthropic-version",
	"anthropic-beta",
	"openai-beta",
] as const

const decodeMetadata = Schema.decodeUnknownOption(
	Schema.Struct({
		...ProviderCredential.fields,
		metadata: Schema.fromJsonString(ResourceMetadata),
	}),
)
const decodeSecret = Schema.decodeUnknownOption(
	Schema.Struct({ provider: ProviderCredential.fields.provider, secret: Schema.String }),
)
const decodeSecretIdRow = Schema.decodeUnknownOption(
	Schema.Struct({ id: Schema.String, secret: Schema.String }),
)
const decodeRow = (row: unknown) => Option.getOrNull(decodeMetadata(row))

const metadataColumns =
	"id, 'provider_credential' AS type, provider, display_name, metadata, created_at, updated_at"

export const PROVIDER_CREDENTIALS_TABLE = `
	CREATE TABLE IF NOT EXISTS provider_credentials (
		id TEXT PRIMARY KEY,
		workspace_id TEXT NOT NULL DEFAULT 'ws_default',
		provider TEXT NOT NULL,
		display_name TEXT NOT NULL,
		metadata TEXT NOT NULL,
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL,
		request_fingerprint TEXT,
		secret TEXT
	)
`

export const PROVIDER_CREDENTIALS_ACTIVE_INDEX =
	"CREATE INDEX IF NOT EXISTS provider_credentials_active ON provider_credentials (created_at DESC, id) WHERE secret IS NOT NULL"

export const PROVIDER_CREDENTIALS_WORKSPACE_INDEX =
	"CREATE INDEX IF NOT EXISTS provider_credentials_workspace ON provider_credentials (workspace_id, created_at DESC, id) WHERE secret IS NOT NULL"

export interface ProviderCredentialChange {
	readonly display_name?: string
	readonly metadata?: Readonly<Record<string, string | null>> | null
	readonly secret?: string
}

export type ProviderCredentialUpdate =
	| { readonly status: "updated"; readonly credential: ProviderCredential }
	| { readonly status: "missing" }
	| { readonly status: "metadata_limit" }

const pageCursor = (credential: ProviderCredential) =>
	`${Date.parse(credential.created_at)}:${credential.id}`

export const makeProviderCredentials = (
	sql: CustodySql,
	network: typeof fetch,
	now: () => number,
	encryption: CustodyEncryption = defaultCustodyEncryption,
) => {
	sql.transaction(() => {
		sql.exec(PROVIDER_CREDENTIALS_TABLE)
		const columns = Array.from(sql.exec("PRAGMA table_info(provider_credentials)"))
		const hasColumn = (name: string) =>
			columns.some((column) => "name" in column && column.name === name)
		if (!hasColumn("workspace_id")) {
			sql.exec(
				"ALTER TABLE provider_credentials ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'ws_default'",
			)
		}
		if (!hasColumn("metadata")) {
			sql.exec("ALTER TABLE provider_credentials ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}'")
		}
		if (!hasColumn("updated_at")) {
			sql.exec("ALTER TABLE provider_credentials ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''")
			sql.exec("UPDATE provider_credentials SET updated_at = created_at")
		}
		if (!hasColumn("request_fingerprint")) {
			sql.exec("ALTER TABLE provider_credentials ADD COLUMN request_fingerprint TEXT")
		}
		sql.exec(PROVIDER_CREDENTIALS_ACTIVE_INDEX)
		sql.exec(PROVIDER_CREDENTIALS_WORKSPACE_INDEX)
	})
	const { cipher, scope } = encryption
	const aad = (id: string) => `provider_credential:${scope}:${id}`

	const first = (query: string, ...bindings: ReadonlyArray<string | number | null>) =>
		Array.from(sql.exec(query, ...bindings))[0]

	const get = (id: ProviderCredentialId, workspaceId?: WorkspaceId): ProviderCredential | null =>
		decodeRow(
			workspaceId === undefined
				? first(
						`SELECT ${metadataColumns} FROM provider_credentials WHERE id = ? AND secret IS NOT NULL`,
						id,
					)
				: first(
						`SELECT ${metadataColumns} FROM provider_credentials WHERE id = ? AND workspace_id = ? AND secret IS NOT NULL`,
						id,
						workspaceId,
					),
		)

	const dispatchWithCredential = async (
		id: ProviderCredentialId,
		provider: ProviderCredentialProvider,
		request: Request,
		send: ReturnType<typeof inferenceRoute>["send"],
	): Promise<ProviderDispatch> => {
		const row = Option.getOrNull(
			decodeSecret(first("SELECT provider, secret FROM provider_credentials WHERE id = ?", id)),
		)
		if (row === null || row.provider !== provider || request.signal.aborted) {
			return {
				response: new Response("The agent's provider credential is unavailable.", { status: 403 }),
			}
		}
		const opened = cipher.open(row.secret, aad(id))
		if (!opened.ok) {
			return { response: new Response(CREDENTIAL_LOCKED_MESSAGE, { status: 503 }) }
		}
		const held: HeldSecret = {
			token: opened.value,
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: [request.url] },
				send,
			},
		}
		const headers = new Headers({ [CREDENTIAL_HEADER]: id })
		for (const name of inferenceHeaders) {
			const value = request.headers.get(name)
			if (value !== null) {
				headers.set(name, value)
			}
		}
		const call = makeCredentialedFetch({ read: () => held, ended: () => false }, network)
		const result = await call(new Request(request, { headers }), "binary")
		if ("refused" in result) {
			return {
				response: new Response(result.refused, { status: result.status }),
				...(result.outcome_unconfirmed === true ? { outcome_unconfirmed: true } : {}),
			}
		}
		const { response } = result
		if (response.status >= 300 && response.status < 400) {
			void response.body?.cancel().catch(() => undefined)
			return { response: new Response("Provider redirects are refused.", { status: 502 }) }
		}
		return { response }
	}
	const forwardWithCredential = async (...args: Parameters<typeof dispatchWithCredential>) =>
		(await dispatchWithCredential(...args)).response

	return {
		get,
		list: (
			cursor: string | null,
			limit: number,
			workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
		) => {
			const split = cursor === null ? -1 : cursor.indexOf(":")
			const after =
				cursor === null || split < 0
					? null
					: {
							created_at: new Date(Number(cursor.slice(0, split))).toISOString(),
							id: cursor.slice(split + 1),
						}
			const rows = Array.from(
				after === null
					? sql.exec(
							`SELECT ${metadataColumns} FROM provider_credentials
							 WHERE workspace_id = ? AND secret IS NOT NULL ORDER BY created_at DESC, id LIMIT ?`,
							workspaceId,
							limit + 1,
						)
					: sql.exec(
							`SELECT ${metadataColumns} FROM provider_credentials
							 WHERE workspace_id = ? AND secret IS NOT NULL AND (created_at < ? OR (created_at = ? AND id > ?))
							 ORDER BY created_at DESC, id LIMIT ?`,
							workspaceId,
							after.created_at,
							after.created_at,
							after.id,
							limit + 1,
						),
				decodeRow,
			).filter((row) => row !== null)
			const data = rows.slice(0, limit)
			const last = data.at(-1)
			return {
				data,
				next_page: rows.length > limit && last !== undefined ? pageCursor(last) : null,
			}
		},
		create: (
			id: ProviderCredentialId,
			provider: ProviderCredentialProvider,
			displayName: string,
			metadata: ProviderCredential["metadata"],
			secret: CredentialSecret,
			fingerprint: string | null,
			workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
		): ProviderCredential | null =>
			sql.transaction(() => {
				const at = new Date(now()).toISOString()
				const created = decodeRow(
					Array.from(
						sql.exec(
							`INSERT INTO provider_credentials
							 (id, workspace_id, provider, display_name, metadata, created_at, updated_at, request_fingerprint, secret)
							 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING ${metadataColumns}`,
							id,
							workspaceId,
							provider,
							displayName,
							encodeResourceMetadata(metadata),
							at,
							at,
							fingerprint,
							cipher.seal(Redacted.value(secret), aad(id)),
						),
					)[0],
				)
				return created !== null || fingerprint === null
					? created
					: decodeRow(
							first(
								`SELECT ${metadataColumns} FROM provider_credentials
								 WHERE id = ? AND workspace_id = ? AND request_fingerprint = ? AND secret IS NOT NULL`,
								id,
								workspaceId,
								fingerprint,
							),
						)
			}),
		update: (
			id: ProviderCredentialId,
			change: ProviderCredentialChange,
			workspaceId?: WorkspaceId,
		): ProviderCredentialUpdate =>
			sql.transaction(() => {
				const current = get(id, workspaceId)
				if (current === null) {
					return { status: "missing" }
				}
				const currentMetadata = encodeResourceMetadata(current.metadata)
				const metadata =
					change.metadata === undefined
						? currentMetadata
						: mergeResourceMetadata(currentMetadata, change.metadata)
				if (metadata === undefined) {
					return { status: "metadata_limit" }
				}
				if (change.secret !== undefined) {
					sql.exec(
						"UPDATE provider_credentials SET secret = ? WHERE id = ?",
						cipher.seal(change.secret, aad(id)),
						id,
					)
				}
				sql.exec(
					"UPDATE provider_credentials SET display_name = ?, metadata = ?, updated_at = ? WHERE id = ?",
					change.display_name ?? current.display_name,
					metadata,
					new Date(now()).toISOString(),
					id,
				)
				const credential = get(id, workspaceId)
				return credential === null ? { status: "missing" } : { status: "updated", credential }
			}),
		remove: (id: ProviderCredentialId, workspaceId?: WorkspaceId): boolean =>
			sql.transaction(() => {
				const exists =
					workspaceId === undefined
						? first("SELECT id FROM provider_credentials WHERE id = ?", id)
						: first(
								"SELECT id FROM provider_credentials WHERE id = ? AND workspace_id = ?",
								id,
								workspaceId,
							)
				if (exists === undefined) {
					return false
				}
				// Keep the id so a saved agent version can never acquire a different key at this id.
				sql.exec(
					`UPDATE provider_credentials SET secret = NULL, display_name = '', metadata = '{}',
					 updated_at = ? WHERE id = ? AND secret IS NOT NULL`,
					new Date(now()).toISOString(),
					id,
				)
				return true
			}),
		rewrap: (direction: CustodyRewrapDirection): CustodyRewrapResult =>
			sql.transaction(() => {
				let updated = 0
				let skipped = 0
				let lockedCount = 0
				for (const row of sql.exec(
					"SELECT id, secret FROM provider_credentials WHERE secret IS NOT NULL",
				)) {
					const parsed = Option.getOrNull(decodeSecretIdRow(row))
					if (parsed === null) {
						continue
					}
					const next = rewrapCustodyValue(cipher, parsed.secret, aad(parsed.id), direction)
					if (next.status === "updated") {
						sql.exec(
							"UPDATE provider_credentials SET secret = ? WHERE id = ?",
							next.value,
							parsed.id,
						)
						updated += 1
					} else if (next.status === "locked") {
						lockedCount += 1
					} else {
						skipped += 1
					}
				}
				return { updated, skipped, locked: lockedCount }
			}),
		dispatch: (
			id: ProviderCredentialId,
			provider: ProviderCredentialProvider,
			request: Request,
		): Promise<Response> => {
			const route = routes[provider].find(({ url }) => url === request.url)
			return request.method === "POST" && route !== undefined
				? forwardWithCredential(id, provider, request, route.send)
				: Promise.resolve(
						new Response("This address cannot use a provider credential.", { status: 403 }),
					)
		},
		dispatchWorkflowModel: (
			workspaceId: WorkspaceId,
			id: ProviderCredentialId,
			body: string,
		): Promise<ProviderDispatch> => {
			if (get(id, workspaceId)?.provider !== "openrouter") {
				return Promise.resolve({ response: new Response(null, { status: 403 }) })
			}
			const request = new Request(openRouterChat.url, {
				method: "POST",
				redirect: "manual",
				headers: { "content-type": "application/json" },
				body,
				signal: AbortSignal.timeout(90_000),
			})
			return dispatchWithCredential(id, "openrouter", request, openRouterChat.send)
		},
		dispatchJudgment: (id: ProviderCredentialId, body: string): Promise<Response> => {
			const provider = get(id)?.provider
			if (!isDecisionCredentialProvider(provider)) {
				return Promise.resolve(
					new Response("The decision credential is unavailable.", { status: 403 }),
				)
			}
			const request = storedJudgmentRequest(provider, body)
			return Result.isFailure(request)
				? Promise.resolve(request.failure)
				: forwardWithCredential(id, provider, request.success, BEARER_SEND)
		},
	}
}
