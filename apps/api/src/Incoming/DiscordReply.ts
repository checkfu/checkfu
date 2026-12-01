export const discordReplyText = (
	content: ReadonlyArray<{ readonly text: string }>,
	truncated = false,
): string => {
	const text = content.map((block) => block.text).join("")
	if (text.trim() === "") {
		return "The Checkfu run ended without a text reply."
	}
	return truncated && !text.endsWith("…") ? text + "…" : text
}
