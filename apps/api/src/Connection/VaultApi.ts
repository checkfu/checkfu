import type * as Schema from "effect/Schema"
import { isLocalOrPrivateHost } from "@checkfu/sdk/WebhookUrl"
import {
	API_CALL_TIMEOUT_MS,
	answerOf,
	requestOf,
	uncertainApiAnswer,
} from "../OpenApi/OpenApiCall.ts"
import type { ApiAnswer, ApiRequest } from "../OpenApi/OpenApiCall.ts"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import { makeCredentialedFetch } from "./MachineFetch.ts"
import type { SecretCustody } from "./SecretCustody.ts"
import type { CredentialResolver } from "./CredentialResolver.ts"

export const makeVaultApi = (
	custody: Pick<SecretCustody, "read" | "ended">,
	fetchFn: typeof fetch = fetch,
	resolve?: CredentialResolver,
) => {
	const credentialed = makeCredentialedFetch(custody, fetchFn, resolve)
	return async (
		credentialId: string,
		request: ApiRequest,
		signal?: AbortSignal,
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
		const timeout = AbortSignal.timeout(API_CALL_TIMEOUT_MS)
		const deadline = signal === undefined ? timeout : AbortSignal.any([timeout, signal])
		let outgoing: Request
		try {
			outgoing = requestOf(request, [[CREDENTIAL_HEADER, credentialId]], deadline)
		} catch {
			return { ok: false, message: "The API request could not be built." } satisfies ApiAnswer
		}
		try {
			const answered = await credentialed(outgoing)
			if ("refused" in answered) {
				return answered.status === 502
					? uncertainApiAnswer(request.method, answered.refused)
					: ({ ok: false, message: answered.refused } satisfies ApiAnswer)
			}
			return await answerOf(answered, request.method, deadline)
		} catch {
			return uncertainApiAnswer(request.method, "The API response could not be read.")
		}
	}
}
