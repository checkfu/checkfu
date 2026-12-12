const runtimePrefix = "session-runtime/"

export const conversationName = (session: string, generation?: number): string =>
	generation === undefined ? session : `${runtimePrefix}${generation}/${session}`

export const canonicalSessionOf = (conversation: string | undefined): string | undefined => {
	if (conversation?.startsWith(runtimePrefix) !== true) {
		return conversation
	}
	return /^session-runtime\/[1-9][0-9]*\/([^/]+)$/u.exec(conversation)?.[1]
}
