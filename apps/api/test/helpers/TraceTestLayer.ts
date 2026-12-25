import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { makeAesGcmCustodyCipher } from "../../src/Connection/CustodyCipher.ts"
import { TraceTransport } from "../../src/Webhooks/TraceTransport.ts"
import { traceCustody } from "../../src/Webhooks/TraceCustody.ts"
export const traceTestLayer = Layer.succeed(
	TraceTransport,
	traceCustody(
		makeAesGcmCustodyCipher({ keys: ["test-collector-key", "older-collector-key"] }),
		() => Effect.succeed(200),
	),
)
