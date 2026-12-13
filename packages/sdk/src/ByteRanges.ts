export const byteCount = (value: string | undefined): bigint | undefined =>
	value !== undefined && /^\d+$/u.test(value) ? BigInt(value) : undefined

export const contentRange = (value: string | undefined) => {
	const match = value === undefined ? null : /^bytes (\d+)-(\d+)\/(\d+|\*)$/iu.exec(value)
	if (match === null) {
		return undefined
	}
	const start = byteCount(match[1])
	const end = byteCount(match[2])
	const total = byteCount(match[3])
	if (
		start === undefined ||
		end === undefined ||
		end < start ||
		(match[3] !== "*" && (total === undefined || end >= total))
	) {
		return undefined
	}
	return { start, end, total }
}

export const requestedRange = (value: string | undefined) => {
	const match = value === undefined ? null : /^bytes=(\d*)-(\d*)$/iu.exec(value.trim())
	if (match === null) {
		return undefined
	}
	const start = byteCount(match[1])
	const end = byteCount(match[2])
	if (start === undefined) {
		return end === undefined ? undefined : { type: "suffix" as const, length: end }
	}
	return end !== undefined && end < start ? undefined : { type: "from" as const, start, end }
}

export const matchesRange = (
	requested: NonNullable<ReturnType<typeof requestedRange>>,
	received: NonNullable<ReturnType<typeof contentRange>>,
): boolean => {
	const { start, end, total } = received
	if (requested.type === "suffix") {
		if (total === undefined) {
			const length = end - start + 1n
			return length === requested.length || (start === 0n && length < requested.length)
		}
		return (
			end === total - 1n && start === (total > requested.length ? total - requested.length : 0n)
		)
	}
	if (start !== requested.start) {
		return false
	}
	if (total === undefined) {
		return requested.end === undefined || end <= requested.end
	}
	const stop = requested.end === undefined || requested.end >= total ? total - 1n : requested.end
	return end === stop
}
