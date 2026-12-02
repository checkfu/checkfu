import { createScanner } from "jsonc-parser/lib/esm/main.js"
import type { SyntaxKind } from "jsonc-parser/lib/esm/main.js"

// The scanner declares its token codes as an ambient const enum.
const OPEN_BRACE: SyntaxKind.OpenBraceToken = 1
const CLOSE_BRACE: SyntaxKind.CloseBraceToken = 2
const OPEN_BRACKET: SyntaxKind.OpenBracketToken = 3
const CLOSE_BRACKET: SyntaxKind.CloseBracketToken = 4
const COMMA: SyntaxKind.CommaToken = 5
const STRING: SyntaxKind.StringLiteral = 10
const EOF: SyntaxKind.EOF = 17

export const duplicateJsonMember = (raw: string): string | undefined => {
	const scopes: Array<Set<string> | null> = []
	const scanner = createScanner(raw, true)
	let previous: SyntaxKind | undefined
	for (let token = scanner.scan(); token !== EOF; token = scanner.scan()) {
		if (token === OPEN_BRACE) {
			scopes.push(new Set())
		} else if (token === OPEN_BRACKET) {
			scopes.push(null)
		} else if (token === CLOSE_BRACE || token === CLOSE_BRACKET) {
			scopes.pop()
		} else if (token === STRING && (previous === OPEN_BRACE || previous === COMMA)) {
			const scope = scopes.at(-1)
			if (scope !== undefined && scope !== null) {
				const key = scanner.getTokenValue()
				if (scope.has(key)) {
					// The scanner can find a possible duplicate in malformed JSON.
					// Only report it when the document is valid JSON.
					try {
						JSON.parse(raw)
					} catch {
						return undefined
					}
					const line = scanner.getTokenStartLine() + 1
					const column = scanner.getTokenStartCharacter() + 1
					return `Duplicate object member at line ${line}, column ${column}.`
				}
				scope.add(key)
			}
		}
		previous = token
	}
	return undefined
}
