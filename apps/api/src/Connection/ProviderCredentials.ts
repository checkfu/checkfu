import {
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_OPENAI_BASE_URL,
	DEFAULT_OPENROUTER_BASE_URL,
} from "@checkfu/harnesses/providers"
import { BEARER_SEND, TOKEN_PLACEHOLDER } from "@checkfu/sdk/CredentialTarget"
import { isDecisionCredentialProvider, ProviderCredential } from "@checkfu/sdk/Schemas"
import type {
	CredentialSecret,
	ProviderCredentialId,
	ProviderCredentialProvider,
} from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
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
import { makeMachineFetch } from "./MachineFetch.ts"
import type { CustodySql, HeldSecret } from "./SecretCustody.ts"
import { SYSTEM_ONE_ATTEMPT_TIMEOUT_MS, SYSTEM_ONE_URL } from "./ProviderCredentialRegistry.ts"

const endpoints: Readonly<Record<ProviderCredentialProvider, ReadonlyArray<string>>> = {
	openai: [`${DEFAULT_OPENAI_BASE_URL}/responses`],
	deepseek: ["https://api.deepseek.com/anthropic/v1/messages"],
	anthropic: [
		`${DEFAULT_ANTHROPIC_BASE_URL}/v1/messages`,
		`${DEFAULT_ANTHROPIC_BASE_URL}/v1/messages?beta=true`,
	],
	openrouter: [
		`${DEFAULT_OPENROUTER_BASE_URL}/responses`,
		`${DEFAULT_OPENROUTER_BASE_URL}/messages`,
		`${DEFAULT_OPENROUTER_BASE_URL}/messages?beta=true`,
		`${DEFAULT_OPENROUTER_BASE_URL}/chat/completions`,
	],
	typesafe: [],
}

const OPENROUTER_DECISIONS_URL = "https://openrouter.ai/api/alpha/decisions"
const decodeDecisionBody = Schema.decodeOption(Schema.fromJsonString(Schema.JsonObject))

const inferenceHeaders = [
	"accept",
	"content-type",
	"anthropic-version",
	"anthropic-beta",
	"openai-beta",
] as const

const decodeMetadata = Schema.decodeUnknownOption(ProviderCredential)
const decodeSecret = Schema.decodeUnknownOption(
	Schema.Struct({ provider: ProviderCredential.fields.provider, secret: Schema.String }),
)
const decodeSecretIdRow = Schema.decodeUnknownOption(
	Schema.Struct({ id: Schema.String, secret: Schema.String }),
)

const metadataColumns = "id, 'provider_credential' AS type, provider, display_name, created_at"

export const PROVIDER_CREDENTIALS_TABLE = `
	CREATE TABLE IF NOT EXISTS provider_credentials (
		id TEXT PRIMARY KEY,
		provider TEXT NOT NULL,
		display_name TEXT NOT NULL,
		created_at TEXT NOT NULL,
		secret TEXT
	)
`

export const PROVIDER_CREDENTIALS_ACTIVE_INDEX =
	"CREATE INDEX IF NOT EXISTS provider_credentials_active ON provider_credentials (created_at DESC, id) WHERE secret IS NOT NULL"

export const makeProviderCredentials = (
	sql: CustodySql,
	network: typeof fetch,
	now: () => number,
	encryption: CustodyEncryption = defaultCustodyEncryption,
) => {
	sql.exec(PROVIDER_CREDENTIALS_TABLE)
	sql.exec(PROVIDER_CREDENTIALS_ACTIVE_INDEX)
	const { cipher, scope } = encryption
	const aad = (id: string) => `provider_credential:${scope}:${id}`

	const first = (query: string, id: ProviderCredentialId) => Array.from(sql.exec(query, id))[0]

	const get = (id: ProviderCredentialId): ProviderCredential | null =>
		Option.getOrNull(
			decodeMetadata(
				first(
					`SELECT ${metadataColumns} FROM provider_credentials WHERE id = ? AND secret IS NOT NULL`,
					id,
				),
			),
		)

	const forwardWithCredential = async (
		id: ProviderCredentialId,
		provider: ProviderCredentialProvider,
		request: Request,
	): Promise<Response> => {
		const row = Option.getOrNull(
			decodeSecret(first("SELECT provider, secret FROM provider_credentials WHERE id = ?", id)),
		)
		if (row === null || row.provider !== provider || request.signal.aborted) {
			return new Response("The agent's provider credential is unavailable.", { status: 403 })
		}
		const opened = cipher.open(row.secret, aad(id))
		if (!opened.ok) {
			return new Response(CREDENTIAL_LOCKED_MESSAGE, { status: 503 })
		}
		const held: HeldSecret = {
			token: opened.value,
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: [request.url] },
				send:
					provider === "anthropic" || provider === "deepseek"
						? { type: "header", name: "x-api-key", value: TOKEN_PLACEHOLDER }
						: BEARER_SEND,
			},
		}
		const headers = new Headers({ [CREDENTIAL_HEADER]: id })
		for (const name of inferenceHeaders) {
			const value = request.headers.get(name)
			if (value !== null) {
				headers.set(name, value)
			}
		}
		const call = makeMachineFetch({ read: () => held, ended: () => false }, network)
		const response = await call(new Request(request, { headers }))
		if (response.status >= 300 && response.status < 400) {
			void response.body?.cancel().catch(() => undefined)
			return new Response("Provider redirects are refused.", { status: 502 })
		}
		return response
	}

	return {
		get,
		list: (): ReadonlyArray<ProviderCredential> =>
			Array.from(
				sql.exec(
					`SELECT ${metadataColumns} FROM provider_credentials
					 WHERE secret IS NOT NULL ORDER BY created_at DESC, id`,
				),
				(row) => Option.getOrNull(decodeMetadata(row)),
			).filter((row) => row !== null),
		create: (
			id: ProviderCredentialId,
			provider: ProviderCredentialProvider,
			displayName: string,
			secret: CredentialSecret,
		): ProviderCredential | null =>
			sql.transaction(() => {
				const rows = sql.exec(
					`INSERT INTO provider_credentials (id, provider, display_name, created_at, secret)
					 VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING RETURNING ${metadataColumns}`,
					id,
					provider,
					displayName,
					new Date(now()).toISOString(),
					cipher.seal(Redacted.value(secret), aad(id)),
				)
				return Option.getOrNull(decodeMetadata(Array.from(rows)[0]))
			}),
		revoke: (id: ProviderCredentialId): void => {
			// Keep the id so a saved agent version can never acquire a different key at this id.
			sql.exec("UPDATE provider_credentials SET secret = NULL, display_name = '' WHERE id = ?", id)
		},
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
		): Promise<Response> =>
			request.method === "POST" && endpoints[provider].includes(request.url)
				? forwardWithCredential(id, provider, request)
				: Promise.resolve(
						new Response("This address cannot use a provider credential.", { status: 403 }),
					),
		dispatchJudgment: (id: ProviderCredentialId, body: string): Promise<Response> => {
			const provider = get(id)?.provider
			if (!isDecisionCredentialProvider(provider)) {
				return Promise.resolve(
					new Response("The decision credential is unavailable.", { status: 403 }),
				)
			}
			let endpoint = SYSTEM_ONE_URL
			let requestBody = body
			if (provider === "openrouter") {
				endpoint = OPENROUTER_DECISIONS_URL
				const input = Option.getOrUndefined(decodeDecisionBody(body))
				if (input === undefined || typeof input.model !== "string") {
					return Promise.resolve(new Response("A decision model ID is required.", { status: 400 }))
				}
				if (input.model === "jev-latest") {
					requestBody = JSON.stringify({ ...input, model: "~typesafe/jev-latest" })
				}
			}
			return forwardWithCredential(
				id,
				provider,
				new Request(endpoint, {
					method: "POST",
					redirect: "manual",
					headers: { "content-type": "application/json" },
					body: requestBody,
					signal: AbortSignal.timeout(SYSTEM_ONE_ATTEMPT_TIMEOUT_MS),
				}),
			)
		},
	}
}
