import { visit } from "jsonc-parser/lib/esm/main.js"

export const duplicateJsonMember = (raw: string): string | undefined => {
	const keys: Array<Set<string>> = []
	let duplicate: string | undefined
	visit(raw, {
		onObjectBegin: () => {
			keys.push(new Set())
		},
		onObjectProperty: (key, _offset, _length, line, column) => {
			const scope = keys.at(-1)
			if (scope?.has(key) === true) {
				duplicate ??= `Duplicate object member at line ${line + 1}, column ${column + 1}.`
			}
			scope?.add(key)
		},
		onObjectEnd: () => {
			keys.pop()
		},
	})
	return duplicate
}
