import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"
import {
	API_CALL_TIMEOUT_MS,
	openApiAnswerOf,
	requestOf,
	uncertainApiAnswer,
} from "@checkfu/pi/openapi"
import type { ApiAnswer, ApiRequest } from "@checkfu/pi/openapi"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import { makeCredentialedFetch } from "./MachineFetch.ts"
import type { SecretCustody } from "./SecretCustody.ts"
import type { CredentialResolver } from "./CredentialResolver.ts"
import { fixedHeaderRefused, matchesFixedRequestHeaders } from "./FixedRequestHeaders.ts"
import type { FixedRequestHeaders } from "./FixedRequestHeaders.ts"

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const redactAnswer = (
	answer: Extract<ApiAnswer, { ok: true }>,
	redact: (value: Schema.Json) => Schema.Json,
): ApiAnswer => {
	const { allow_structured, ...http } = answer
	const parsed = parseJson(answer.body)
	if (Option.isSome(parsed)) {
		const cleaned = JSON.stringify(redact(parsed.value))
		if (cleaned !== JSON.stringify(parsed.value)) {
			return { ...answer, body: cleaned }
		}
	}
	const text = redact(answer.body)
	return {
		...http,
		body: typeof text === "string" ? text : "",
		...(allow_structured === true && Option.isSome(parsed) ? { allow_structured } : {}),
	}
}

export const makeVaultApi = (
	custody: Pick<SecretCustody, "read" | "ended"> & {
		readonly locked?: (credentialId: string) => boolean
	},
	fetchFn: typeof fetch = fetch,
	resolve?: CredentialResolver,
) => {
	const credentialed = makeCredentialedFetch(custody, fetchFn, resolve)
	return async (
		credentialId: string,
		request: ApiRequest,
		signal?: AbortSignal,
		expectedAuthorization?: string,
		responseLimit?: number,
		fixedHeaders: FixedRequestHeaders = [],
	): Promise<Schema.Json> => {
		if (signal?.aborted === true) {
			return { ok: false, message: "The API request was interrupted." } satisfies ApiAnswer
		}
		const target = URL.canParse(request.url) ? new URL(request.url) : null
		if (
			target === null ||
			target.protocol !== "https:" ||
			target.username !== "" ||
			target.password !== "" ||
			target.hash !== "" ||
			isLocalOrPrivateHost(target.hostname)
		) {
			return {
				ok: false,
				message: "The API request needs a public HTTPS address.",
			} satisfies ApiAnswer
		}
		if (!matchesFixedRequestHeaders(fixedHeaders, request.headers)) {
			return fixedHeaderRefused
		}
		const timeout = AbortSignal.timeout(API_CALL_TIMEOUT_MS)
		const deadline = signal === undefined ? timeout : AbortSignal.any([timeout, signal])
		let outgoing: Request
		try {
			outgoing = requestOf(request, [[CREDENTIAL_HEADER, credentialId]], deadline)
		} catch {
			return { ok: false, message: "The API request could not be built." } satisfies ApiAnswer
		}
		try {
			const answered = await credentialed(outgoing, "text", expectedAuthorization, fixedHeaders)
			if ("refused" in answered) {
				if (answered.fixed_header_refused === true) {
					return fixedHeaderRefused
				}
				return answered.status === 502
					? uncertainApiAnswer(request.method, answered.refused)
					: ({
							ok: false,
							message: answered.refused,
							no_effect: true,
							...(answered.reconnect === true ? { reconnect: true as const } : {}),
						} satisfies ApiAnswer)
			}
			const reply = await openApiAnswerOf(
				answered.response,
				request.method,
				deadline,
				answered.contentType,
				responseLimit,
			)
			return reply.ok ? redactAnswer(reply, answered.redact) : reply
		} catch {
			return uncertainApiAnswer(request.method, "The API response could not be read.")
		}
	}
}
