import type * as Schema from "effect/Schema"
import { API_CALL_TIMEOUT_MS, answerOf, requestOf } from "../OpenApi/OpenApiCall.ts"
import type { ApiAnswer, ApiRequest } from "../OpenApi/OpenApiCall.ts"
import { CREDENTIAL_HEADER } from "../Workspace/MachineCredentials.ts"
import { makeCredentialedFetch } from "./MachineFetch.ts"
import type { SecretCustody } from "./SecretCustody.ts"

export const makeVaultApi = (
	custody: Pick<SecretCustody, "read" | "ended">,
	fetchFn: typeof fetch = fetch,
) => {
	const credentialed = makeCredentialedFetch(custody, (input, init) =>
		fetchFn(input, { ...init, signal: AbortSignal.timeout(API_CALL_TIMEOUT_MS) }),
	)
	return async (credentialId: string, request: ApiRequest): Promise<Schema.Json> => {
		const answered = await Promise.resolve()
			.then(() => credentialed(requestOf(request, [[CREDENTIAL_HEADER, credentialId]])))
			.catch(() => ({ refused: "The API request failed." }))
		if ("refused" in answered) {
			return { ok: false, message: answered.refused } satisfies ApiAnswer
		}
		return (await answerOf(answered).catch((): ApiAnswer => ({
			ok: false,
			message: "The API's answer could not be read.",
		}))) satisfies ApiAnswer
	}
}
