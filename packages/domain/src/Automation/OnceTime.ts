export const onceTime = (at: string): number => {
	const calendar = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?Z$/u.exec(at)?.[1]
	if (calendar === undefined) {
		return 0
	}
	const ms = Date.parse(at)
	return Number.isFinite(ms) && ms > 0 && new Date(ms).toISOString().slice(0, 19) === calendar
		? ms
		: 0
}

export const onceText = (at: number): string => {
	if (at <= 0) {
		return ""
	}
	const text = new Date(at).toISOString()
	return text.endsWith(".000Z") ? `${text.slice(0, 19)}Z` : text
}
