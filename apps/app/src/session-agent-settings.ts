import { MAX_AGENT_SYSTEM_LENGTH } from "@checkfu/sdk/Limits"
import { Schema } from "effect"
import { ReasoningEffort } from "./effect-ui/AgentReads.ts"

export const SessionOverrideDraft = Schema.Struct({
	model: Schema.String,
	effort: Schema.NullOr(ReasoningEffort),
	instructionsMode: Schema.Literals(["inherit", "replace", "omit"]),
	instructions: Schema.String,
})
type SessionOverrideDraft = typeof SessionOverrideDraft.Type

export const SessionOverrideInput = Schema.Struct({
	model: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
	effort: Schema.optionalKey(ReasoningEffort),
	system: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

export const emptySessionOverrides: SessionOverrideDraft = {
	model: "",
	effort: null,
	instructionsMode: "inherit",
	instructions: "",
}

export const SessionOverrideChange = {
	changes: Schema.Struct({
		model: Schema.optionalKey(SessionOverrideDraft.fields.model),
		effort: Schema.optionalKey(SessionOverrideDraft.fields.effort),
		instructionsMode: Schema.optionalKey(SessionOverrideDraft.fields.instructionsMode),
		instructions: Schema.optionalKey(SessionOverrideDraft.fields.instructions),
	}),
}

const isAgentSystem = Schema.is(
	Schema.String.check(Schema.isMaxCodePoints(MAX_AGENT_SYSTEM_LENGTH)),
)
export const sessionOverrideError = ({ instructionsMode, instructions }: SessionOverrideDraft) =>
	instructionsMode !== "replace"
		? null
		: instructions.trim() === ""
			? "Enter instructions or choose No instructions."
			: isAgentSystem(instructions)
				? null
				: `Enter up to ${MAX_AGENT_SYSTEM_LENGTH.toLocaleString("en-US")} characters.`

export const sessionOverrideInput = ({
	model,
	effort,
	instructionsMode,
	instructions,
}: SessionOverrideDraft) => {
	const modelId = model.trim()
	if (modelId === "" && effort === null && instructionsMode === "inherit") {
		return undefined
	}
	return {
		...(modelId === "" ? {} : { model: { id: modelId } }),
		...(effort === null ? {} : { effort }),
		...(instructionsMode === "inherit"
			? {}
			: { system: instructionsMode === "omit" ? null : instructions }),
	}
}
