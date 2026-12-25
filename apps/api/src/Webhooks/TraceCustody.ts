import type { ExporterConfig } from "@checkfu/sdk/Traces"
import * as Effect from "effect/Effect"
import { canSealCustody, rewrapCustodyValue } from "../Connection/CustodyCipher.ts"
import type { CustodyCipherService } from "../Connection/CustodyCipher.ts"
import type { TraceTransport } from "./TraceTransport.ts"
const aad = (workspace: string, id: string, endpoint: string) =>
	JSON.stringify([workspace, id, endpoint])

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
					? cipher.seal(JSON.stringify(headers), aad(workspace, id, endpoint))
					: null,
			),
		rewrapTraceHeaders: (workspace, id, endpoint, sealed, direction) =>
			Effect.sync(() =>
				rewrapCustodyValue(cipher, sealed, aad(workspace, id, endpoint), direction),
			),
		sendTrace: (workspace, id, endpoint, sealed, body, protocol) =>
			Effect.gen(function* () {
				const opened = cipher.open(sealed, aad(workspace, id, endpoint))
				if (!opened.ok || !cipher.isSealed(sealed)) {
					return null
				}
				return yield* deliver(endpoint, opened.value, body, protocol)
			}),
	}) satisfies TraceTransport["Service"]
