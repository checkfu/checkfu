import { pollRequest, readPollPage } from "@checkfu/integrations/polling"
import { CatalogPollPage } from "@checkfu/domain/Automation"
import { API_CALL_TIMEOUT_MS, OPENAPI_USER_AGENT, openApiAnswerOf } from "@checkfu/pi/openapi"
import { MAX_AUTOMATION_EACH_ITEMS } from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import type { CredentialResolver } from "./CredentialResolver.ts"
import { makeCredentialedFetch } from "./MachineFetch.ts"
import type { SecretCustody } from "./SecretCustody.ts"

export interface VaultCatalogPollInput {
	readonly source: string
	readonly poll: string
	readonly settings: Readonly<Record<string, string>>
	readonly inputs: Readonly<Record<string, string>>
	readonly cursor: string | null
	readonly nowMs: number
}

const MAX_PAGE_BYTES = 64 * 1024
const utf8 = new TextEncoder()
const readJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const decodePage = Schema.decodeUnknownOption(CatalogPollPage)
const refused = { ok: false, message: "The catalog poll could not read a valid page." } as const
export type VaultCatalogPollAnswer =
	| typeof refused
	| (typeof CatalogPollPage.Type & { readonly ok: true; readonly hasMore?: boolean })

export const makeVaultCatalogPoll = (
	custody: Pick<SecretCustody, "read" | "ended"> & Partial<Pick<SecretCustody, "locked">>,
	fetchFn: typeof fetch = fetch,
	resolve?: CredentialResolver,
) => {
	const send = makeCredentialedFetch(custody, fetchFn, resolve)
	return async (
		credentialId: string,
		input: VaultCatalogPollInput,
		signal?: AbortSignal,
		expectedAuthorization?: string,
	): Promise<VaultCatalogPollAnswer> => {
		if (signal?.aborted === true) {
			return refused
		}
		const timeout = AbortSignal.timeout(API_CALL_TIMEOUT_MS)
		const deadline = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
		const { source, poll } = input
		const options = { ...input, maxPageSize: MAX_AUTOMATION_EACH_ITEMS }

		try {
			const prepared = pollRequest(source, poll, options)
			if (parsePublicHttpsWebhookUrl(prepared.url) === null) {
				return refused
			}
			const headers = new Headers(prepared.headers)
			headers.set(CREDENTIAL_HEADER, credentialId)
			if (!headers.has("user-agent")) {
				headers.set("user-agent", OPENAPI_USER_AGENT)
			}
			const received = await send(
				new Request(prepared, { headers, signal: deadline }),
				"text",
				expectedAuthorization,
			)
			if ("refused" in received) {
				return refused
			}
			const { response } = received
			const reply = await openApiAnswerOf(
				response,
				prepared.method,
				deadline,
				received.contentType,
				MAX_PAGE_BYTES,
			)
			if (!reply.ok || reply.status < 200 || reply.status >= 300) {
				return refused
			}
			const data = readJson(reply.body)
			if (Option.isNone(data)) {
				return refused
			}
			const decoded = readPollPage(
				source,
				poll,
				received.redact(data.value),
				response.headers,
				options,
			)
			const page = decodePage(decoded)
			if (Option.isNone(page)) {
				return refused
			}
			const result = {
				...page.value,
				...("hasMore" in decoded && typeof decoded.hasMore === "boolean"
					? { hasMore: decoded.hasMore }
					: {}),
			}
			return utf8.encode(JSON.stringify(result)).byteLength > MAX_PAGE_BYTES
				? refused
				: { ok: true as const, ...result }
		} catch {
			return refused
		}
	}
}
