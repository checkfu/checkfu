export function timeAgo(iso: string, now = Date.now()): string {
	const s = Math.max(1, Math.round((now - new Date(iso).getTime()) / 1000))
	if (s < 60) {
		return "just now"
	}
	const m = Math.round(s / 60)
	if (m < 60) {
		return `${m}m ago`
	}
	const h = Math.round(m / 60)
	if (h < 48) {
		return `${h}h ago`
	}
	return `${Math.round(h / 24)}d ago`
}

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
