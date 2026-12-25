import * as Schema from "effect/Schema"

const hex = (bytes: number, description: string) =>
	Schema.String.check(Schema.isPattern(new RegExp(`^[0-9a-f]{${bytes * 2}}$`, "u"))).annotate({
		description,
	})

const UnixNano = Schema.String.check(Schema.isPattern(/^\d{1,20}$/u)).annotate({
	description: "Nanoseconds since the Unix epoch, as a decimal string",
})

/** One attribute of a span or a resource, in the OpenTelemetry JSON encoding. */
export const TraceAttribute = Schema.Struct({
	key: Schema.String,
	value: Schema.Union([
		Schema.Struct({ stringValue: Schema.String }),
		Schema.Struct({
			intValue: Schema.String.check(Schema.isPattern(/^-?\d{1,19}$/u)).annotate({
				description: "A whole number, as a decimal string",
			}),
		}),
		Schema.Struct({ boolValue: Schema.Boolean }),
	]),
})
export type TraceAttribute = typeof TraceAttribute.Type

/** One span of a turn's trace, in the OpenTelemetry JSON encoding. */
export const TraceSpan = Schema.Struct({
	traceId: hex(16, "The trace's id: the same for every span of one turn"),
	spanId: hex(8, "The span's id"),
	parentSpanId: Schema.optionalKey(hex(8, "The span this one is part of")),
	name: Schema.String,
	kind: Schema.Literals([1, 2, 3]).annotate({
		description: "1 internal, 2 server (the turn), 3 client (a model request or a tool call)",
	}),
	startTimeUnixNano: UnixNano,
	endTimeUnixNano: UnixNano,
	attributes: Schema.Array(TraceAttribute),
	status: Schema.Struct({
		code: Schema.Literals([0, 1, 2]).annotate({ description: "0 unset, 1 ok, 2 error" }),
		message: Schema.optionalKey(Schema.String),
	}),
})
export type TraceSpan = typeof TraceSpan.Type

/** A turn as one trace, in the OpenTelemetry trace data JSON shape a collector takes. */
export const SessionTurnTrace = Schema.Struct({
	resourceSpans: Schema.Array(
		Schema.Struct({
			resource: Schema.Struct({ attributes: Schema.Array(TraceAttribute) }),
			scopeSpans: Schema.Array(
				Schema.Struct({
					scope: Schema.Struct({ name: Schema.String }),
					spans: Schema.Array(TraceSpan),
				}),
			),
		}),
	),
})
export type SessionTurnTrace = typeof SessionTurnTrace.Type

/** Destination and sampling policy returned without delivery credentials. */
export const ExporterConfig = Schema.Struct({
	name: Schema.String.annotate({ description: "Display name for this collector." }).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(100),
	),
	endpoint: Schema.String.check(Schema.isMaxLength(2048)).annotate({
		description: "Full public HTTPS trace ingestion URL, including its path.",
	}),
	protocol: Schema.Literals(["otlp_http_json", "otlp_http_protobuf"]).annotate({
		description: "Send trace data over HTTPS as OTLP JSON or OTLP protobuf.",
	}),
	enabled: Schema.Boolean.annotate({ description: "Export sampled turns automatically." }),
	sample_rate: Schema.Finite.annotate({
		description: "Fraction of completed turns to export, from 0 to 1.",
	}).check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1)),
})
export type ExporterConfig = typeof ExporterConfig.Type

/** Outcome of the most recent attempt, excluding response content. */
export const ExportResult = Schema.Struct({
	status: Schema.Literals(["delivered", "retrying", "failed"]),
	http_status: Schema.NullOr(Schema.Int),
	attempt: Schema.Int,
	at: Schema.Int,
})
export type ExportResult = typeof ExportResult.Type

/** Credentials accepted only when creating a destination. */
export const ExportHeaders = Schema.Record(
	Schema.String,
	Schema.String.check(Schema.isMaxLength(4096)),
).check(Schema.isMaxProperties(16))
