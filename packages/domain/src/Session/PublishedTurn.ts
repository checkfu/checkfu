import type { PublishedTurn } from "@checkfu/harnesses/session-protocol"
import { truncateText } from "@checkfu/sdk/Schemas"
import { MAX_MESSAGE_TEXT_LENGTH } from "./SessionTypes.ts"

const maximumExchanges = 16
const maximumCharacters = 32_768

export const retainPublishedTurn = (
	history: ReadonlyArray<PublishedTurn>,
	turn: number,
	input: ReadonlyArray<string>,
	reply: string,
): ReadonlyArray<PublishedTurn> => {
	const newest = {
		turn,
		user: truncateText(input.join("\n"), MAX_MESSAGE_TEXT_LENGTH),
		assistant: truncateText(reply, MAX_MESSAGE_TEXT_LENGTH),
	}
	const kept: Array<PublishedTurn> = [newest]
	let characters = newest.user.length + newest.assistant.length
	for (const exchange of history.slice(-(maximumExchanges - 1)).toReversed()) {
		characters += exchange.user.length + exchange.assistant.length
		if (characters > maximumCharacters) {
			break
		}
		kept.push(exchange)
	}
	return kept.toReversed()
}
