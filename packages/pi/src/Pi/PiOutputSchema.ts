import type { AssistantMessage } from "@earendil-works/pi-ai"
import { contentText } from "@earendil-works/pi-ai/utils/text"
import {
	GenerationTask,
	ROOT_CONVERSATION_ID,
	UserEntry,
	defineExtension,
	hook,
} from "@earendil-works/pi-durable"
import type { EntryRecord, Extension, HookApi } from "@earendil-works/pi-durable"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { TurnOutputContract } from "../Protocol/TurnOutput.ts"
import { isRefusalAssistantMessage } from "../Providers/Refusals.ts"
import { ActiveUsage, TurnOutputDoc } from "./PiDocRegistry.ts"
import type { TurnOutputState } from "./PiDocRegistry.ts"
import { gradeReply } from "./ReplyGrade.ts"

const CORRECTION_PREFIX = "Your reply does not match the required output schema (correction "

/** The line added to a turn's input that tells the model the shape its final reply must take. */
export const outputInstruction = (schema: Schema.JsonObject): string =>
	`\n\nEnd with a final reply that is only a JSON value matching this JSON Schema, with no other text:\n${JSON.stringify(schema)}`

/** The message that sends a reply back to the model with what was wrong with it. */
const correctionPrompt = (
	correction: number,
	retries: number,
	errors: ReadonlyArray<string>,
): string =>
	`${CORRECTION_PREFIX}${correction} of ${retries}).\n${errors.map((error) => `- ${error}`).join("\n")}\nReply again with only the corrected JSON value.`

/** Which correction a user message is, or 0 when the run did not send it. */
export const correctionNumber = (text: string): number => {
	if (!text.startsWith(CORRECTION_PREFIX)) {
		return 0
	}
	const rest = text.slice(CORRECTION_PREFIX.length)
	const n = Number.parseInt(rest.slice(0, rest.indexOf(" ")), 10)
	return Number.isSafeInteger(n) && n > 0 ? n : 0
}

const replyText = (message: AssistantMessage): string =>
	contentText(
		message.content.filter((block) => block.type === "text"),
		"",
	)

type EntryPages = HookApi["entries"]
type HookContext = Parameters<EntryPages>[3]
type EntryCursor = Parameters<EntryPages>[2]

/** How many corrections the run has sent so far: read from its latest user message at or before `upTo`. */
export const correctionsSent = async (
	entries: EntryPages,
	context: HookContext,
	upTo?: EntryRecord["id"],
): Promise<number> => {
	let cursor: EntryCursor
	do {
		const page = await entries(
			{ order: "descending", ...(upTo === undefined ? {} : { maxEntryId: upTo }) },
			32,
			cursor,
			context,
		)
		for (const entry of page.items) {
			if (entry.kind === UserEntry.kind) {
				const message = entry.model?.[0]
				return message?.role === "user" ? correctionNumber(contentText(message.content, "")) : 0
			}
		}
		cursor = page.next
	} while (cursor !== undefined)
	return 0
}

const decodeSchema = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

/** The contract of the turn `operationId`, or null when it asked for no output schema. */
export const contractOf = (
	state: TurnOutputState | undefined,
	operationId: string | null | undefined,
): TurnOutputContract | null => {
	if (state === undefined || state.schema === "" || state.operation !== operationId) {
		return null
	}
	const schema = decodeSchema(state.schema)
	return Option.isSome(schema) ? { schema: schema.value, retries: state.retries } : null
}

/**
 * Pi Durable extension that holds a turn's final reply to its output schema: a reply that does not match is sent back
 * to the model with the errors, in the same run, up to the turn's retries.
 */
export const outputSchemaExtension = (): Extension =>
	defineExtension({
		name: "checkfu-output-schema",
		hooks: [
			hook(GenerationTask, {
				async onYield(answer, api, context) {
					if (api.conversationId !== ROOT_CONVERSATION_ID || isRefusalAssistantMessage(answer)) {
						return undefined
					}
					const state = await api.snapshot(TurnOutputDoc, context)
					if (state === undefined || state.schema === "" || state.retries === 0) {
						return undefined
					}
					const active = await api.snapshot(ActiveUsage, context)
					const contract = contractOf(state, active?.operation)
					if (contract === null) {
						return undefined
					}
					const grade = gradeReply(replyText(answer), contract.schema)
					if (grade.status === "valid") {
						return undefined
					}
					const sent = await correctionsSent(
						(query, limit, cursor, ctx) => api.entries(query, limit, cursor, ctx),
						context,
					)
					return sent >= contract.retries
						? undefined
						: {
								kind: "continue",
								continue: correctionPrompt(sent + 1, contract.retries, grade.errors),
							}
				},
			}),
		],
	})
