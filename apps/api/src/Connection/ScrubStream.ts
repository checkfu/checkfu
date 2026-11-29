import { REDACTED, secretForms } from "./Scrub.ts"

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
	if (a.length === 0) {
		return b
	}
	const joined = new Uint8Array(a.length + b.length)
	joined.set(a)
	joined.set(b, a.length)
	return joined
}

const startsAt = (buffer: Uint8Array, at: number, form: Uint8Array): boolean => {
	if (at + form.length > buffer.length) {
		return false
	}
	for (let index = 1; index < form.length; index += 1) {
		if (buffer[at + index] !== form[index]) {
			return false
		}
	}
	return true
}

const emit = (
	pieces: ReadonlyArray<Uint8Array>,
	controller: TransformStreamDefaultController<Uint8Array>,
) => {
	for (const piece of pieces) {
		if (piece.length > 0) {
			controller.enqueue(piece)
		}
	}
}

export const scrubStream = (
	secrets: ReadonlyArray<string>,
): TransformStream<Uint8Array, Uint8Array> | null => {
	const encoder = new TextEncoder()
	const forms = [...new Set(secrets.flatMap(secretForms))]
		.map((form) => encoder.encode(form))
		.toSorted((a, b) => b.length - a.length)
	if (forms.length === 0) {
		return null
	}
	const byFirst = new Map<number, Array<Uint8Array>>()
	for (const form of forms) {
		const first = form[0] ?? 0
		byFirst.set(first, [...(byFirst.get(first) ?? []), form])
	}
	const firsts = [...byFirst.keys()]
	const mark = encoder.encode(REDACTED)
	const keep = (forms[0]?.length ?? 1) - 1
	let carry = new Uint8Array(0)

	const scan = (buffer: Uint8Array, limit: number) => {
		const out: Array<Uint8Array> = []
		const next = new Map(firsts.map((first) => [first, -2]))
		let from = 0
		let at = 0
		while (at < limit) {
			let candidate = -1
			for (const first of firsts) {
				let found = next.get(first) ?? -1
				if (found !== -1 && found < at) {
					found = buffer.indexOf(first, at)
					next.set(first, found)
				}
				if (found !== -1 && found < limit && (candidate === -1 || found < candidate)) {
					candidate = found
				}
			}
			if (candidate === -1) {
				at = limit
				break
			}
			const form = byFirst.get(buffer[candidate] ?? 0)?.find((f) => startsAt(buffer, candidate, f))
			if (form === undefined) {
				at = candidate + 1
				continue
			}
			out.push(buffer.subarray(from, candidate), mark)
			at = candidate + form.length
			from = at
		}
		out.push(buffer.subarray(from, at))
		return { out, rest: buffer.slice(at) }
	}

	return new TransformStream({
		transform(chunk, controller) {
			const buffer = concat(carry, chunk)
			const { out, rest } = scan(buffer, Math.max(0, buffer.length - keep))
			carry = rest
			emit(out, controller)
		},
		flush(controller) {
			const { out } = scan(carry, carry.length)
			carry = new Uint8Array(0)
			emit(out, controller)
		},
	})
}
