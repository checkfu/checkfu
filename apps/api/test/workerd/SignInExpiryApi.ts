import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import type { ApiShape } from "../../src/Api.ts"
import { API_WORKER_ID, COMPATIBILITY_DATE } from "../../src/Compatibility.ts"

/** Under the API Worker's name, the one call a Connection makes to it while a sign-in is open. */
export class SignInExpiryApi extends Cloudflare.Worker<
	SignInExpiryApi,
	Pick<ApiShape, "credentialAccess">
>()(API_WORKER_ID) {}

export default SignInExpiryApi.make(
	{ main: import.meta.url, workersDev: false, compatibility: { date: COMPATIBILITY_DATE } },
	Effect.succeed({ credentialAccess: () => Effect.succeed("held" as const) }),
)
