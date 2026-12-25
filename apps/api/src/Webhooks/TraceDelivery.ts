import { ExportHeaders, SessionTurnTrace } from "@checkfu/sdk/Traces"
import type { ExporterConfig } from "@checkfu/sdk/Traces"
import * as Effect from "effect/Effect"
import * as OtlpSerialization from "effect/observability/OtlpSerialization"
import * as Schema from "effect/Schema"
import { readWebhookEgressConfig, makeDefaultWebhookHttpSender } from "./WebhookEgress.ts"
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(ExportHeaders))
const decodeTrace = Schema.decodeUnknownSync(Schema.fromJsonString(SessionTurnTrace))

const protobufBody = (trace: string) =>
	Effect.map(OtlpSerialization.OtlpSerialization, (otlp) =>
		otlp.traces({
			resourceSpans: decodeTrace(trace).resourceSpans.map(({ resource, scopeSpans }) => ({
				resource: { attributes: [...resource.attributes], droppedAttributesCount: 0 },
				scopeSpans: scopeSpans.map(({ scope, spans }) => ({
					scope,
					spans: spans.map((span) => ({
						...span,
						parentSpanId: span.parentSpanId,
						attributes: [...span.attributes],
						droppedAttributesCount: 0,
						events: [],
						droppedEventsCount: 0,
						links: [],
						droppedLinksCount: 0,
					})),
				})),
			})),
		}),
	).pipe(Effect.provide(OtlpSerialization.layerProtobuf))

export const sendTrace = (
	url: string,
	encoded: string,
	trace: string,
	protocol: ExporterConfig["protocol"],
) =>
	Effect.gen(function* () {
		const headers = decode(encoded)
		const config = yield* readWebhookEgressConfig
		if (
			config.egressUrl !== null &&
			config.egressToken !== null &&
			headers["authorization"] !== undefined
		) {
			return null
		}
		const sender = yield* makeDefaultWebhookHttpSender(config)
		const body = protocol === "otlp_http_protobuf" ? yield* protobufBody(trace) : trace
		const result = yield* sender.send({ url, headers, body, timeoutMs: 5000 })
		return result.kind === "response" ? result.status : null
	})
