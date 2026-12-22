import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import type { ErrorCode } from "@checkfu/sdk/ErrorCodes"

type Problem = "invalid" | "missing" | "archived" | "corrupt" | "unavailable"

export class ResourceInputError extends Data.TaggedError("ResourceInputError")<{
	readonly kind: Problem
	readonly message: string
	readonly details: { readonly code?: ErrorCode; readonly resource_id?: string }
}> {
	get retryable() {
		return this.kind === "unavailable" || this.kind === "corrupt"
	}
}

export const refuseInput = (
	kind: Problem,
	message: string,
	details: ResourceInputError["details"] = {},
) =>
	Effect.fail(
		new ResourceInputError({
			kind,
			message,
			details:
				kind === "missing"
					? { code: ERROR_CODES.resourceNotFound, ...details }
					: kind === "archived"
						? { code: ERROR_CODES.resourceArchived, ...details }
						: details,
		}),
	)
