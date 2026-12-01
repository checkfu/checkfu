export const CLIENT_EVENT_ID_MAX_LENGTH = 128

export const CLIENT_EVENT_ID_MESSAGE = `must be 1 to ${CLIENT_EVENT_ID_MAX_LENGTH} characters with no leading or trailing whitespace`

export const isClientEventId = (value: string): boolean =>
	value.length >= 1 && value.length <= CLIENT_EVENT_ID_MAX_LENGTH && value.trim() === value

// A Headers object can accept control bytes that the HTTP transport will reject.
const invalidHeaderByte = /[^\t\u0020-\u007e\u0080-\u00ff]/u

export const idempotencyHeaderError = (value: unknown): string | undefined => {
	if (typeof value !== "string" || !isClientEventId(value)) {
		return CLIENT_EVENT_ID_MESSAGE
	}
	return invalidHeaderByte.test(value) ? "must be valid text for an HTTP header" : undefined
}
