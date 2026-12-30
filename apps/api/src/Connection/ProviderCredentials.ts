import {
	CATALOG_PROVIDERS,
	chatCompletionsRoute,
	deriveStoredProvider,
} from "@checkfu/pi/catalog-providers"
import type { CatalogInferenceRoute, CatalogProvider } from "@checkfu/pi/catalog-providers"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import { readBoundedBodyResult } from "@checkfu/sdk/BoundedBody"
import { BEARER_SEND, TOKEN_PLACEHOLDER } from "@checkfu/sdk/CredentialTarget"
import { hasPublicHost } from "@checkfu/sdk/WebhookUrl"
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
import { CREDENTIAL_LOCKED_MESSAGE, defaultCustodyEncryption } from "./CustodyCipher.ts"
import type {
	CustodyEncryption,
	CustodyRewrapDirection,
	CustodyRewrapResult,
} from "./CustodyCipher.ts"
import { makeCredentialedFetch } from "./MachineFetch.ts"
import { rewrapRows } from "./RewrapRows.ts"
import type { CustodySql, HeldSecret } from "./SecretCustody.ts"
import { storedJudgmentRequest } from "../Judgment/StoredJudgmentRequest.ts"
import { StoredModelList, StoredProviderDefinition } from "./ProviderCredentialRegistry.ts"

/** The most bytes of an answer that a workflow step or a judgment reads. */
export const MAX_UPSTREAM_DISPATCH_BODY_BYTES = 512 * 1024

interface ProviderDispatch {
	readonly response: Response
	readonly outcome_unconfirmed?: true
}

/** A listed model's price in USD per million tokens. */
export interface ListedTokenPrice {
	readonly input: number
	readonly output: number
	readonly cache_read?: number
	readonly cache_write?: number
}

/** What a workflow model step gets back: the status, and the answer's text when it is a 200. */
export interface WorkflowModelReply {
	readonly status: number
	readonly text: string
	readonly outcome_unconfirmed?: true
	readonly listed_price?: ListedTokenPrice
}

const listedPrice = async (
	spec: CatalogProvider["spec"],
	model: string,
): Promise<ListedTokenPrice | undefined> => {
	const { listedCost, loadModelTables } = await import("@checkfu/pi/provider-runtime")
	await loadModelTables([spec.id])
	const cost = listedCost(spec, model)
	return cost === undefined
		? undefined
		: {
				input: cost.input,
				output: cost.output,
				cache_read: cost.cacheRead,
				cache_write: cost.cacheWrite,
			}
}

const decodeChatRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

/**
 * The request a workflow model step sends to its credential's provider. A model named the way
 * the workspace lists it, `provider/model`, is sent under the provider's own name for it. A
 * router is told to bill the reply's cost and to send the request to one provider only.
 */
const workflowModelRequest = (provider: string, body: string) => {
	const chat = Option.getOrUndefined(decodeChatRequest(body))
	const named = chat?.["model"]
	if (chat === undefined || typeof named !== "string") {
		return undefined
	}
	const prefix = `${provider}/`
	// OpenRouter lists both auto and openrouter/auto as native IDs.
	const qualified =
		named.startsWith(prefix) && (provider !== "openrouter" || named.includes("/", prefix.length))
	const model = qualified ? named.slice(prefix.length) : named
	if (provider === "openrouter") {
		return {
			model,
			body: JSON.stringify({
				...chat,
				model,
				usage: { include: true },
				provider: {
					allow_fallbacks: false,
					...(chat["response_format"] === undefined ? {} : { require_parameters: true }),
				},
			}),
		}
	}
	return { model, body: JSON.stringify({ ...chat, model }) }
}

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
const decodeRow = (row: unknown) => Option.getOrNull(decodeMetadata(row))

const decodeDefinition = Schema.decodeUnknownOption(
	Schema.Struct({ definition: Schema.NullOr(Schema.fromJsonString(StoredProviderDefinition)) }),
)
const encodeDefinition = Schema.encodeSync(Schema.fromJsonString(StoredProviderDefinition))
const encodeModels = Schema.encodeSync(Schema.fromJsonString(StoredModelList))
const decodeModelsRow = Schema.decodeUnknownOption(
	Schema.Struct({
		provider: ProviderCredential.fields.provider,
		models: Schema.fromJsonString(StoredModelList),
	}),
)
const decodeModelPage = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
	),
)

const metadataColumns = `id, 'provider_credential' AS type, provider, display_name,
	COALESCE(json_extract(definition, '$.source'), 'curated') AS source,
	json_extract(definition, '$.base_url') AS base_url, json_extract(definition, '$.format') AS format,
	metadata, created_at, updated_at`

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
		secret TEXT,
		definition TEXT,
		models TEXT
	)
`

const PROVIDER_CREDENTIALS_ACTIVE_INDEX =
	"CREATE INDEX IF NOT EXISTS provider_credentials_active ON provider_credentials (created_at DESC, id) WHERE secret IS NOT NULL"

const PROVIDER_CREDENTIALS_WORKSPACE_INDEX =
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

/** A refused key, the models a saved provider's list returned, or null when no list was read. */
export type KeyCheck = "refused" | StoredModelList | null

/** How long a key check waits for the provider before saving the key unchecked. */
const KEY_CHECK_TIMEOUT_MS = 5000
const MODEL_LIST_MAX_BYTES = 4 * 1024 * 1024
// The messages format pages its model list, 20 ids by default and at most 1000.
const MESSAGES_MODEL_PAGE_LIMIT = 1000
const MODEL_LIST_LIMIT = 500
const MODEL_ID_MAX_LENGTH = 256

const listUrl = (url: string, definition: StoredProviderDefinition | null) => {
	if (definition?.format !== "anthropic-messages") {
		return url
	}
	const paged = new URL(url)
	paged.searchParams.set("limit", String(MESSAGES_MODEL_PAGE_LIMIT))
	return paged.toString()
}

const keyHeldFor = (token: string, url: string, route: CatalogInferenceRoute): HeldSecret => ({
	token,
	auth: {
		type: "static_secret",
		scope: { match: "exact", targets: [url] },
		send: {
			type: "header",
			name: route.header,
			value: route.value.replace("{key}", TOKEN_PLACEHOLDER),
		},
	},
})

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
		if (!hasColumn("definition")) {
			sql.exec("ALTER TABLE provider_credentials ADD COLUMN definition TEXT")
		}
		if (!hasColumn("models")) {
			sql.exec("ALTER TABLE provider_credentials ADD COLUMN models TEXT")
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
		route: CatalogInferenceRoute,
	): Promise<ProviderDispatch> => {
		if (!hasPublicHost(request.url)) {
			// A 403 would read as a refused key; this one is not sent, and sending it again changes nothing.
			return {
				response: new Response(
					`The request was not sent: the base_url of the saved provider credential ${id} is not a public HTTPS address. Save a provider credential with a public base_url and choose it on the agent.`,
					{ status: 400 },
				),
			}
		}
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
		const held = keyHeldFor(opened.value, request.url, route)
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
				// A 502 here comes after the request was sent, and what the provider did with it is not known: 504 says so.
				response: new Response(result.refused, {
					status: result.status === 502 ? 504 : result.status,
				}),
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

	// Only a 401 is a definite answer: a key limited to inference may get 403 for the list.
	// Any other status, a timeout or a provider without a model list leaves the key to the first turn.
	const checkKey = async (
		provider: string,
		definition: StoredProviderDefinition | null,
		secret: string,
	): Promise<KeyCheck> => {
		const route =
			definition === null
				? CATALOG_PROVIDERS.get(provider)?.modelList
				: deriveStoredProvider(provider, definition)?.modelList
		if (route === undefined || !hasPublicHost(route.url)) {
			return null
		}
		const url = listUrl(route.url, definition)
		const held = keyHeldFor(secret, url, route)
		const call = makeCredentialedFetch({ read: () => held, ended: () => false }, network)
		const request = new Request(url, {
			headers: { [CREDENTIAL_HEADER]: "key-check", accept: "application/json" },
			signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
		})
		const result = await call(request, "binary").catch(() => null)
		if (result === null || "refused" in result) {
			return null
		}
		const { response } = result
		if (response.status === 401 || definition === null || !response.ok) {
			void response.body?.cancel().catch(() => undefined)
			return response.status === 401 ? "refused" : null
		}
		const body = await readBoundedBodyResult({
			body: response.body,
			contentLength: response.headers.get("content-length"),
			maximumBytes: MODEL_LIST_MAX_BYTES,
			signal: request.signal,
		}).catch(() => null)
		const page = body?.ok === true ? Option.getOrUndefined(decodeModelPage(body.body)) : undefined
		if (page === undefined) {
			return null
		}
		const ids = new Set(
			page.data
				.map(({ id }) => id)
				.filter((id) => id.length > 0 && id.length <= MODEL_ID_MAX_LENGTH),
		)
		return { ids: [...ids].slice(0, MODEL_LIST_LIMIT), read_at: new Date(now()).toISOString() }
	}

	const storedDefinition = (id: ProviderCredentialId) =>
		Option.getOrUndefined(
			decodeDefinition(first("SELECT definition FROM provider_credentials WHERE id = ?", id)),
		)?.definition

	// A key saved with an address goes to that address only, whatever the catalog says later.
	const savedProvider = (
		id: ProviderCredentialId,
		provider: string,
	): CatalogProvider | undefined => {
		const definition = storedDefinition(id)
		return definition === undefined
			? undefined
			: definition === null
				? CATALOG_PROVIDERS.get(provider)
				: deriveStoredProvider(provider, definition)
	}

	const checkReplacementKey = async (
		id: ProviderCredentialId,
		secret: string,
		workspaceId?: WorkspaceId,
	): Promise<KeyCheck> => {
		const current = get(id, workspaceId)
		const definition = storedDefinition(id)
		return current !== null && definition !== undefined
			? checkKey(current.provider, definition, secret)
			: null
	}

	const create = (
		id: ProviderCredentialId,
		provider: ProviderCredentialProvider,
		displayName: string,
		metadata: ProviderCredential["metadata"],
		secret: CredentialSecret,
		fingerprint: string | null,
		workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID,
		definition: StoredProviderDefinition | null = null,
		models: StoredModelList | null = null,
	): ProviderCredential | null =>
		sql.transaction(() => {
			const at = new Date(now()).toISOString()
			const created = decodeRow(
				Array.from(
					sql.exec(
						`INSERT INTO provider_credentials
						 (id, workspace_id, provider, display_name, metadata, created_at, updated_at, request_fingerprint, secret, definition, models)
						 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING ${metadataColumns}`,
						id,
						workspaceId,
						provider,
						displayName,
						encodeResourceMetadata(metadata),
						at,
						at,
						fingerprint,
						cipher.seal(Redacted.value(secret), aad(id)),
						definition === null ? null : encodeDefinition(definition),
						models === null ? null : encodeModels(models),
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
		})

	/** A stored key that cannot be opened is one the new key replaces. */
	const holdsKey = (id: ProviderCredentialId, secret: string): boolean => {
		const row = Option.getOrNull(
			decodeSecret(first("SELECT provider, secret FROM provider_credentials WHERE id = ?", id)),
		)
		const opened = row === null ? undefined : cipher.open(row.secret, aad(id))
		return opened?.ok === true && opened.value === secret
	}

	const update = (
		id: ProviderCredentialId,
		change: ProviderCredentialChange,
		workspaceId?: WorkspaceId,
		models: StoredModelList | null = null,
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
			const displayName = change.display_name ?? current.display_name
			const keyReplaced = change.secret !== undefined && !holdsKey(id, change.secret)
			if (change.secret !== undefined) {
				sql.exec(
					"UPDATE provider_credentials SET secret = ?, models = ? WHERE id = ?",
					cipher.seal(change.secret, aad(id)),
					models === null ? null : encodeModels(models),
					id,
				)
			}
			if (
				keyReplaced ||
				displayName !== current.display_name ||
				canonicalJson(JSON.parse(metadata)) !== canonicalJson(current.metadata)
			) {
				// The audit log tells one change from the next by this time, so no two changes share it.
				const at = Math.max(now(), Date.parse(current.updated_at) + 1)
				sql.exec(
					"UPDATE provider_credentials SET display_name = ?, metadata = ?, updated_at = ? WHERE id = ?",
					displayName,
					metadata,
					new Date(at).toISOString(),
					id,
				)
			}
			const credential = get(id, workspaceId)
			return credential === null ? { status: "missing" } : { status: "updated", credential }
		})

	return {
		get,
		create,
		update,
		/** Saves a new credential unless its provider refuses the key, with the models its list returned. */
		createChecked: async (
			id: ProviderCredentialId,
			provider: ProviderCredentialProvider,
			displayName: string,
			metadata: ProviderCredential["metadata"],
			secret: string,
			fingerprint: string | null,
			definition: StoredProviderDefinition | null,
			workspaceId?: WorkspaceId,
		): Promise<ProviderCredential | null | "key_refused"> => {
			const check = await checkKey(provider, definition, secret)
			return check === "refused"
				? "key_refused"
				: create(
						id,
						provider,
						displayName,
						metadata,
						Redacted.make(secret),
						fingerprint,
						workspaceId,
						definition,
						check,
					)
		},
		/** Updates a credential unless its provider refuses a replacement key, which reads its models again. */
		updateChecked: async (
			id: ProviderCredentialId,
			change: ProviderCredentialChange,
			workspaceId?: WorkspaceId,
		): Promise<ProviderCredentialUpdate | { readonly status: "key_refused" }> => {
			const check =
				change.secret === undefined
					? null
					: await checkReplacementKey(id, change.secret, workspaceId)
			return check === "refused"
				? { status: "key_refused" }
				: update(id, change, workspaceId, check)
		},
		/** The model IDs each active credential's provider listed when its key was saved. */
		listModels: (workspaceId: WorkspaceId = DEFAULT_WORKSPACE_ID) =>
			Array.from(
				sql.exec(
					`SELECT provider, models FROM provider_credentials
					 WHERE workspace_id = ? AND secret IS NOT NULL AND models IS NOT NULL
					 ORDER BY created_at DESC, id`,
					workspaceId,
				),
				(row) => Option.getOrNull(decodeModelsRow(row)),
			).flatMap((row) => (row === null ? [] : [{ provider: row.provider, ids: row.models.ids }])),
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
					`UPDATE provider_credentials SET secret = NULL, models = NULL, display_name = '',
					 metadata = '{}', updated_at = ? WHERE id = ? AND secret IS NOT NULL`,
					new Date(now()).toISOString(),
					id,
				)
				return true
			}),
		eraseWorkspace: (workspaceId: WorkspaceId, limit: number): number =>
			Array.from(
				sql.exec(
					`DELETE FROM provider_credentials WHERE id IN
					 (SELECT id FROM provider_credentials WHERE workspace_id = ? LIMIT ?) RETURNING id`,
					workspaceId,
					limit,
				),
			).length,
		rewrap: (direction: CustodyRewrapDirection): CustodyRewrapResult =>
			rewrapRows(sql, cipher, aad, direction, {
				name: "provider_credentials",
				id: "id",
				sealed: "secret",
			}),
		dispatch: (
			id: ProviderCredentialId,
			provider: ProviderCredentialProvider,
			request: Request,
		): Promise<Response> => {
			const route = savedProvider(id, provider)?.routes.find(({ url }) => url === request.url)
			return request.method === "POST" && route !== undefined
				? forwardWithCredential(id, provider, request, route)
				: Promise.resolve(
						new Response("This address cannot use a provider credential.", { status: 403 }),
					)
		},
		/** Sends a workflow model step's request to the provider its credential was saved for. */
		dispatchWorkflowModel: async (
			workspaceId: WorkspaceId,
			id: ProviderCredentialId,
			body: string,
		): Promise<WorkflowModelReply> => {
			const provider = get(id, workspaceId)?.provider
			const saved = provider === undefined ? undefined : savedProvider(id, provider)
			const route = chatCompletionsRoute(saved)
			const sent = provider === undefined ? undefined : workflowModelRequest(provider, body)
			if (
				provider === undefined ||
				saved === undefined ||
				route === undefined ||
				sent === undefined ||
				!hasPublicHost(route.url)
			) {
				return { status: 403, text: "" }
			}
			// A router states each reply's cost. Any other reply is priced from its model's listed price.
			// A listed zero is booked as 0, unlike in a session: as unpriced, one step would stop all work
			// under a blocking budget.
			const listed =
				provider === "openrouter" ? undefined : await listedPrice(saved.spec, sent.model)
			const request = new Request(route.url, {
				method: "POST",
				redirect: "manual",
				headers: { "content-type": "application/json" },
				body: sent.body,
				signal: AbortSignal.timeout(90_000),
			})
			const { response, outcome_unconfirmed } = await dispatchWithCredential(
				id,
				provider,
				request,
				route,
			)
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
			if (!read.ok) {
				// The provider bills an answer that is too large or not text, so its status stays 200.
				return read.reason === "read_failed" || read.reason === "aborted"
					? { status: 502, text: "", outcome_unconfirmed: true }
					: { status: 200, text: "" }
			}
			return {
				status: 200,
				text: read.body,
				...(listed === undefined ? {} : { listed_price: listed }),
			}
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
				: forwardWithCredential(id, provider, request.success, {
						url: request.success.url,
						header: BEARER_SEND.name,
						value: BEARER_SEND.value.replace(TOKEN_PLACEHOLDER, "{key}"),
					})
		},
	}
}
