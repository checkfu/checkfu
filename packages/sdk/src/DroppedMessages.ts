/** The messages an `admission_timeout` error names, listed at the end of its text. */
export const droppedMessages = (message = ""): ReadonlyArray<string> =>
	message
		.slice(message.lastIndexOf(": ") + 2)
		.slice(0, -1)
		.split(", ")
