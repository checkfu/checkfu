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
