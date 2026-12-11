export type FixedRequestHeaders = ReadonlyArray<readonly [name: string, value: string]>

export const fixedHeaderRefused = { _tag: "fixed_header_refused" } as const

export const matchesFixedRequestHeaders = (
	expected: FixedRequestHeaders,
	actual: FixedRequestHeaders,
) =>
	expected.every(([name, value]) => {
		const matches = actual.filter(([candidate]) => candidate.toLowerCase() === name.toLowerCase())
		return matches.length === 1 && matches[0]?.[1] === value
	})
