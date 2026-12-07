const hidden = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{115F}\u{1160}\u{3164}\u{FFA0}]|\p{Variation_Selector}/gu
const SERVER_TEXT_LIMIT = 600

const escapeUnit = (unit: number) => `\\u${unit.toString(16).padStart(4, "0")}`

const showHidden = (text: string, keep: ReadonlySet<string> = new Set()) => {
	let changed = false
	const shown = text.replaceAll(hidden, (character) => {
		if (keep.has(character)) {
			return character
		}
		changed = true
		return Array.from({ length: character.length }, (_, index) =>
			escapeUnit(character.charCodeAt(index)),
		).join("")
	})
	return { text: shown, changed }
}

const layout = new Set(["\n"])
const codeLayout = new Set(["\n", "\t"])

export const showArguments = (input: unknown) => showHidden(JSON.stringify(input, null, 2), layout)

export const showScript = (code: string) => showHidden(code, codeLayout)

export const quoteServerText = (text: string) => {
	const characters = Array.from(text)
	const cut = characters.length > SERVER_TEXT_LIMIT
	const kept = characters.slice(0, SERVER_TEXT_LIMIT).join("")
	const plain = kept
		.split("\n")
		.map((line) => line.replace(/^[\s#>]+/u, ""))
		.join("\n")
	const shown = showHidden(plain, layout)
	return { text: shown.text, cut, changed: shown.changed }
}
