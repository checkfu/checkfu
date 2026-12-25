import { MAX_DENY_MESSAGE_LENGTH } from "@checkfu/sdk/Limits"

export const MAX_RESULT_LENGTH = 16_384

export const lengthError = (value: string | null | undefined, limit: number): string | undefined =>
	(value?.length ?? 0) > limit
		? `Enter up to ${limit.toLocaleString("en-US")} UTF-16 code units.`
		: undefined

export const denialLengthError = (value: string): string | undefined =>
	lengthError(value.trim(), MAX_DENY_MESSAGE_LENGTH)
