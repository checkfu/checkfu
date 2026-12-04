const displayText = (text: string): string => text.replaceAll(/[\t\n\f\r ]+/gu, " ").trim()

type Choice = { readonly id: string; readonly text: string }

export const distinctOptionLabels = (choices: ReadonlyArray<Choice>) => {
	const matching = new Set<string>()
	const reserved = new Map<string, string>()
	for (const { id, text } of choices) {
		const label = displayText(text)
		const existing = reserved.get(label)
		if (existing === undefined) {
			reserved.set(label, id)
		} else if (existing !== id) {
			matching.add(label)
		}
	}
	return ({ id, text }: Choice) => {
		const label = displayText(text)
		if (!matching.has(label)) {
			return text
		}
		const suffix = ` · ${id}`
		let described = displayText(label + suffix)
		while (reserved.has(described)) {
			described += suffix
		}
		return described
	}
}

export function namedOptions(
	options: ReadonlyArray<{ readonly id: string; readonly label: string }>,
) {
	const choices = options.map(({ id, label }) => ({ id, text: displayText(label) }))
	const labelFor = distinctOptionLabels(choices)
	return choices.map((choice) => ({ id: choice.id, label: labelFor(choice) }))
}
