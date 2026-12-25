/** Shortens the hash in an id and keeps what follows it, such as the run and step in an automation's session id. */
export function shortId(id: string, tail = 7): string {
	const sep = id.indexOf("_")
	if (sep === -1 || id.length <= sep + 2 + tail) {
		return id
	}
	const parts = id.split("_")
	const hash = parts.findIndex((part) => part.length >= 24)
	const suffix = hash === -1 ? [] : parts.slice(hash + 1)
	return suffix.length === 0
		? `${id.slice(0, sep)}_…${id.slice(-tail)}`
		: `${id.slice(0, sep)}_…${[parts[hash]?.slice(-tail), ...suffix].join("_")}`
}
