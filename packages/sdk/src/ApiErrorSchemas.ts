import * as Effect from "effect/Effect"
import * as HttpApiSchema from "effect/http-api/HttpApiSchema"
import * as Schema from "effect/Schema"
import { ERROR_CODES, ERROR_TYPES } from "./ErrorCodes.ts"
import type { ErrorCode } from "./ErrorCodes.ts"
import { AutomationId, BudgetEffect, NonEmptyString } from "./Schemas.ts"

/** Schema for a branded non-empty API request identifier. */
export const RequestId = NonEmptyString.pipe(Schema.brand("RequestId"))

export const ErrorAccepted = Schema.Array(Schema.Unknown)
export const ErrorIndex = Schema.Finite
/** Union of all HTTP error status codes returned by the API. */
export type ErrorStatus = keyof typeof ERROR_TYPES
export const ErrorCodeSchema: Schema.Literals<ReadonlyArray<ErrorCode>> = Schema.Literals(
	Object.values(ERROR_CODES),
).annotate({
	identifier: "ErrorCode",
})

/** Optional machine-readable error code schema field that ignores unknown codes on decode. */
export const ErrorCodeField = Schema.optionalKey(ErrorCodeSchema).pipe(
	Schema.catchDecoding(() => Effect.succeedNone),
)

/** The ID of the resource a not-found or archived answer is about, when the request named one. */
const ResourceIdField = Schema.optionalKey(
	Schema.String.annotate({
		description: "ID of the resource the error is about, when the request named one.",
	}),
)

const errorEnvelope = <const S extends ErrorStatus, const Details extends Schema.Struct.Fields>(
	status: S,
	details: Details,
) =>
	Schema.Struct({
		type: Schema.Literal("error"),
		error: Schema.Struct({
			type: Schema.Literal(ERROR_TYPES[status]),
			message: Schema.String,
			code: ErrorCodeField,
			...details,
		}),
		request_id: RequestId,
		accepted: Schema.optionalKey(ErrorAccepted),
		failed_index: Schema.optionalKey(ErrorIndex),
		unconfirmed_index: Schema.optionalKey(ErrorIndex),
	}).pipe(HttpApiSchema.status(status))

/** Map of HTTP error status codes to their API error envelope schemas. */
export const ERRORS = {
	400: errorEnvelope(400, {}),
	401: errorEnvelope(401, {}),
	403: errorEnvelope(403, {}),
	404: errorEnvelope(404, { resource_id: ResourceIdField }),
	406: errorEnvelope(406, {}),
	409: errorEnvelope(409, { resource_id: ResourceIdField }),
	413: errorEnvelope(413, {}),
	415: errorEnvelope(415, {}),
	429: errorEnvelope(429, {}),
	500: errorEnvelope(500, {}),
	503: errorEnvelope(503, {}),
} as const

const handlerErrors = <Conflict extends Schema.Constraint>(conflict: Conflict) => [
	ERRORS[400],
	ERRORS[404],
	conflict,
	ERRORS[429],
	ERRORS[500],
	ERRORS[503],
]
export const HandlerErrors = handlerErrors(ERRORS[409])

export const GuardedArchiveErrors = handlerErrors(
	errorEnvelope(409, {
		resource_id: ResourceIdField,
		automation_id: Schema.optionalKey(AutomationId),
	}),
)
export const BodyErrors = [...HandlerErrors, ERRORS[413], ERRORS[415]]

export const BudgetUpdateErrors = [
	...handlerErrors(
		errorEnvelope(409, {
			resource_id: ResourceIdField,
			budget_effect: Schema.optionalKey(BudgetEffect),
		}),
	),
	ERRORS[413],
	ERRORS[415],
	ERRORS[403],
]
