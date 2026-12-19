export interface ByteRange {
	readonly offset: number
	readonly length: number
}

const singleRange = /^bytes=([0-9]*)-([0-9]*)$/iu

export const requestedRange = (
	header: string | undefined,
	ifRange: string | undefined,
	etag: string,
	size: number,
): ByteRange | "unsatisfiable" | undefined => {
	if (header === undefined || (ifRange !== undefined && ifRange !== etag)) {
		return undefined
	}
	const match = singleRange.exec(header.trim())
	if (match === null) {
		return undefined
	}
	const [, start = "", end = ""] = match
	const total = BigInt(size)
	if (start === "") {
		if (end === "") {
			return undefined
		}
		const suffix = BigInt(end)
		const length = Number(suffix < total ? suffix : total)
		return length === 0 ? "unsatisfiable" : { offset: size - length, length }
	}
	const offset = BigInt(start)
	const last = end === "" ? null : BigInt(end)
	if (last !== null && last < offset) {
		return undefined
	}
	if (offset >= total) {
		return "unsatisfiable"
	}
	const stop = last === null || last >= total ? total : last + 1n
	return { offset: Number(offset), length: Number(stop - offset) }
}

/** A Content-Disposition that downloads the bytes under `filename`. */
export const attachmentNamed = (filename: string) =>
	`attachment; filename*=UTF-8''${encodeURIComponent(filename)
		.replaceAll("'", "%27")
		.replaceAll("(", "%28")
		.replaceAll(")", "%29")
		.replaceAll("*", "%2A")}`

export const contentRange = (range: ByteRange, size: number): string =>
	`bytes ${range.offset}-${range.offset + range.length - 1}/${size}`

const wildcard = /^[\t ]*\*[\t ]*$/u
// HTTP list recipients allow empty members. The sticky match stops at any malformed member.
const entityTagMember = /[\t ]*(?:(?:W\/)?("[!#-~\u0080-\u00ff]*")[\t ]*)?(,|$)/guy

export const matchesETag = (ifNoneMatch: string | undefined, etag: string): boolean => {
	if (ifNoneMatch === undefined) {
		return false
	}
	if (wildcard.test(ifNoneMatch)) {
		return true
	}

	const opaqueTag = etag.startsWith("W/") ? etag.slice(2) : etag
	let matches = false
	for (const [, member, separator] of ifNoneMatch.matchAll(entityTagMember)) {
		matches ||= member === opaqueTag
		if (separator === "") {
			return matches
		}
	}
	return false
}
