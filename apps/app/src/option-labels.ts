const displayText = (text: string): string => text.replaceAll(/[\t\n\f\r ]+/gu, " ").trim()

/** An option: `name`, when given, is what two options must share to need their ids. */
type Choice = { readonly id: string; readonly text: string; readonly name?: string }

export const distinctOptionLabels = (choices: ReadonlyArray<Choice>) => {
	const keyOf = (choice: Choice) => displayText(choice.name ?? choice.text)
	const labels = new Set(choices.map(({ text }) => displayText(text)))
	const matching = new Set<string>()
	const owners = new Map<string, string>()
	for (const choice of choices) {
		const key = keyOf(choice)
		const existing = owners.get(key)
		if (existing === undefined) {
			owners.set(key, choice.id)
		} else if (existing !== choice.id) {
			matching.add(key)
		}
	}
	return (choice: Choice) => {
		if (!matching.has(keyOf(choice))) {
			return choice.text
		}
		const suffix = ` · ${choice.id}`
		let described = displayText(displayText(choice.text) + suffix)
		while (labels.has(described)) {
			described += suffix
		}
		return described
	}
}

export function namedOptions(
	options: ReadonlyArray<{ readonly id: string; readonly label: string; readonly name?: string }>,
) {
	const choices = options.map(({ id, label, name }) => ({
		id,
		text: displayText(label),
		...(name === undefined ? {} : { name }),
	}))
	const labelFor = distinctOptionLabels(choices)
	return choices.map((choice) => ({ id: choice.id, label: labelFor(choice) }))
}
