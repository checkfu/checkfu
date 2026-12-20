/** How a three-way merge of one text ended: a merged text, or lines both sides changed apart. */
export type ThreeWayMerge =
	| { readonly type: "merged"; readonly text: string }
	| { readonly type: "conflict" }

// Past this many cells the line table is not built and the texts count as a conflict.
const MAX_TABLE_CELLS = 4_000_000

const sameLines = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
	a.length === b.length && a.every((line, index) => line === b[index])

/**
 * For each line of `a`, the line of `b` it is kept as in a longest common subsequence, or -1.
 * Null when the texts are too large to compare.
 */
const matchLines = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): Int32Array | null => {
	const match = new Int32Array(a.length).fill(-1)
	let head = 0
	while (head < a.length && head < b.length && a[head] === b[head]) {
		match[head] = head
		head++
	}
	let tailA = a.length
	let tailB = b.length
	while (tailA > head && tailB > head && a[tailA - 1] === b[tailB - 1]) {
		tailA--
		tailB--
		match[tailA] = tailB
	}
	const rows = tailA - head
	const cols = tailB - head
	if (rows === 0 || cols === 0) {
		return match
	}
	if ((rows + 1) * (cols + 1) > MAX_TABLE_CELLS) {
		return null
	}
	const width = cols + 1
	const table = new Uint32Array((rows + 1) * width)
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = cols - 1; j >= 0; j--) {
			table[i * width + j] =
				a[head + i] === b[head + j]
					? (table[(i + 1) * width + j + 1] ?? 0) + 1
					: Math.max(table[(i + 1) * width + j] ?? 0, table[i * width + j + 1] ?? 0)
		}
	}
	let i = 0
	let j = 0
	while (i < rows && j < cols) {
		if (a[head + i] === b[head + j]) {
			match[head + i] = head + j
			i++
			j++
		} else if ((table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0)) {
			i++
		} else {
			j++
		}
	}
	return match
}

/**
 * Merges the changes `ours` and `theirs` each made to `base`, line by line. A stretch of lines
 * changed on one side only takes that side; a stretch both sides changed the same way is kept
 * once; a stretch both changed differently is a conflict.
 */
export const mergeThreeWay = (base: string, ours: string, theirs: string): ThreeWayMerge => {
	const baseLines = base.split("\n")
	const ourLines = ours.split("\n")
	const theirLines = theirs.split("\n")
	const toOurs = matchLines(baseLines, ourLines)
	const toTheirs = matchLines(baseLines, theirLines)
	if (toOurs === null || toTheirs === null) {
		return { type: "conflict" }
	}
	const merged: Array<string> = []
	let b = 0
	let o = 0
	let t = 0
	for (;;) {
		let anchor = b
		while (
			anchor < baseLines.length &&
			((toOurs[anchor] ?? -1) < o || (toTheirs[anchor] ?? -1) < t)
		) {
			anchor++
		}
		const end = anchor === baseLines.length
		const ourEnd = end ? ourLines.length : (toOurs[anchor] ?? ourLines.length)
		const theirEnd = end ? theirLines.length : (toTheirs[anchor] ?? theirLines.length)
		const baseHunk = baseLines.slice(b, anchor)
		const ourHunk = ourLines.slice(o, ourEnd)
		const theirHunk = theirLines.slice(t, theirEnd)
		if (sameLines(ourHunk, baseHunk) || sameLines(ourHunk, theirHunk)) {
			merged.push(...theirHunk)
		} else if (sameLines(theirHunk, baseHunk)) {
			merged.push(...ourHunk)
		} else {
			return { type: "conflict" }
		}
		if (end) {
			return { type: "merged", text: merged.join("\n") }
		}
		merged.push(baseLines[anchor] ?? "")
		b = anchor + 1
		o = ourEnd + 1
		t = theirEnd + 1
	}
}
