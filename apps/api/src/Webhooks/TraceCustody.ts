import type { ExporterConfig } from "@checkfu/sdk/Traces"
import * as Effect from "effect/Effect"
import { canSealCustody } from "../Connection/CustodyCipher.ts"
import type { CustodyCipherService } from "../Connection/CustodyCipher.ts"
import type { TraceTransport } from "./TraceTransport.ts"
export const traceCustody = (
	cipher: CustodyCipherService,
	deliver: (
		endpoint: string,
		headers: string,
		body: string,
		protocol: ExporterConfig["protocol"],
	) => Effect.Effect<number | null>,
) =>
	({
		sealTraceHeaders: (workspace, id, endpoint, headers) =>
			Effect.sync(() =>
				canSealCustody(cipher)
					? cipher.seal(JSON.stringify(headers), JSON.stringify([workspace, id, endpoint]))
					: null,
			),
		sendTrace: (workspace, id, endpoint, sealed, body, protocol) =>
			Effect.gen(function* () {
				const opened = cipher.open(sealed, JSON.stringify([workspace, id, endpoint]))
				if (!opened.ok || !cipher.isSealed(sealed)) {
					return null
				}
				return yield* deliver(endpoint, opened.value, body, protocol)
			}),
	}) satisfies TraceTransport["Service"]
