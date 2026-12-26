import type { AssistantMessage } from "@earendil-works/pi-ai"
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { providerFailureOf } from "../Providers/ProviderFailures.ts"
import { isRefusalAssistantMessage } from "../Providers/Refusals.ts"

/**
 * Why the summary of a conversation's older messages failed. `output_limit`: the answer stopped at its limit;
 * `too_long`: even the smallest part did not fit the window; `no_text`: the model answered without a summary.
 */
const SummaryFailure = Schema.Union([
	Schema.Struct({
		summary_failed: Schema.Literals(["output_limit", "too_long", "refused", "no_text"]),
	}),
	Schema.Struct({
		summary_failed: Schema.Literal("provider"),
		message: Schema.String,
		retryable: Schema.Boolean,
	}),
])
type SummaryFailure = typeof SummaryFailure.Type

const StoredFailure = Schema.fromJsonString(SummaryFailure)
const encodeFailure = Schema.encodeSync(StoredFailure)
const decodeFailure = Schema.decodeUnknownOption(StoredFailure)

const summaryFailureOf = (message: AssistantMessage, contextWindow: number): SummaryFailure => {
	if (isRefusalAssistantMessage(message)) {
		return { summary_failed: "refused" }
	}
	if (message.stopReason !== "stop" && isContextOverflow(message, contextWindow)) {
		return { summary_failed: "too_long" }
	}
	if (message.stopReason === "length") {
		return { summary_failed: "output_limit" }
	}
	if (message.stopReason !== "error") {
		return { summary_failed: "no_text" }
	}
	const { message: text, retryable } = providerFailureOf(message)
	return { summary_failed: "provider", message: text, retryable }
}

/**
 * The failed answer as Pi keeps it. Pi stores only the error text of a failed summary, so the reason goes there. An
 * aborted request keeps its own text: the summary did not fail, its turn ended.
 */
export const withSummaryFailure = (
	message: AssistantMessage,
	contextWindow: number,
): AssistantMessage =>
	message.stopReason === "aborted"
		? message
		: {
				...message,
				content: [],
				stopReason: "error",
				errorMessage: encodeFailure(summaryFailureOf(message, contextWindow)),
			}

/** The reason in the text Pi stored for a failed summary, which puts its own words before it. */
export const storedSummaryFailure = (text: string | undefined): SummaryFailure | undefined => {
	const start = text?.indexOf("{") ?? -1
	return text === undefined || start < 0
		? undefined
		: Option.getOrUndefined(decodeFailure(text.slice(start)))
}

const RESET =
	"start the context over with POST /v1/sessions/{session_id}/reset-context, after which the model no longer knows the conversation so far"
const SWITCH = "switch this session to another model with POST /v1/sessions/{session_id}/runtime"
const LARGER =
	"switch this session to a model with a larger context window with POST /v1/sessions/{session_id}/runtime"

const reasonAndStep = (failure: SummaryFailure, again: string): readonly [string, string] => {
	switch (failure.summary_failed) {
		case "output_limit":
			return [
				"The model reached its output limit before the summary was complete.",
				`${again}. If it fails again, ${SWITCH}, or ${RESET}.`,
			]
		case "too_long":
			return [
				"Even a small part of them did not fit the model's context window.",
				`To go on, ${LARGER}, or ${RESET}.`,
			]
		case "refused":
			return ["The model refused to write it.", `To go on, ${SWITCH}, or ${RESET}.`]
		case "no_text":
			return ["The model wrote no summary.", `${again}. If it fails again, ${SWITCH}, or ${RESET}.`]
		case "provider":
			return [
				/[.!?]$/.test(failure.message) ? failure.message : `${failure.message}.`,
				failure.retryable ? `${again}.` : `${again} once this is resolved, or ${SWITCH}.`,
			]
	}
}

/** What to tell the person whose turn or compact ended because the summary failed. */
export const summaryFailureText = (failure: SummaryFailure, of: "turn" | "compact"): string => {
	const [reason, step] = reasonAndStep(
		failure,
		of === "turn" ? "Send the message again" : "Compact again",
	)
	const head =
		of === "turn"
			? "The conversation is too long for the model's context window, and the summary of its older messages failed."
			: "The summary of the older messages failed."
	return `${head} ${reason} ${step}`
}

/** Whether a program may repeat the same summary by itself. A silent model may not be: each try can cost money. */
export const isRepeatableSummaryFailure = (failure: SummaryFailure): boolean =>
	failure.summary_failed === "provider" && failure.retryable
