import {
	decodeAutomationPolling,
	decodePlatformAutomationConfig,
	publicSchedule,
} from "@checkfu/domain/Automation"
import type { AutomationId } from "@checkfu/domain/Automation"
import { MessageText } from "@checkfu/domain/Session"
import {
	AutomationCronSchedule,
	AutomationDescription,
	AutomationName,
	MAX_IDENTIFIER_LENGTH,
	NonNegativeInt,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { parseAutomationScheduleJson } from "../Workflow/AutomationRunExecutor.ts"
import type { AutomationVersionRecord } from "../Workflow/AutomationStore.ts"
import type { AutomationDraft as AutomationDraftResource, AutomationDraftDocument } from "./Api.ts"
import { graphOfSnapshot } from "./AutomationGraphValidation.ts"
import { sessionInputsOfSnapshot } from "./AutomationSessionInputs.ts"

const StoredSchedule = Schema.Union([
	AutomationCronSchedule,
	Schema.Struct({ type: Schema.Literal("once"), at: NonNegativeInt }),
])

const OptionalDefaultId = Schema.String.check(Schema.isMaxLength(MAX_IDENTIFIER_LENGTH))

export const AutomationDraftDefinition = Schema.Struct({
	name: AutomationName,
	description: Schema.NullOr(AutomationDescription),
	agent_id: OptionalDefaultId,
	agent_version: NonNegativeInt,
	agent_profile: Schema.optionalKey(Schema.NullOr(Schema.String)),
	environment_id: OptionalDefaultId,
	text: Schema.NullOr(MessageText),
	schedule: Schema.NullOr(StoredSchedule),
	session_inputs: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("")),
		Schema.withConstructorDefault(Effect.succeed("")),
	),
	graph: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("")),
		Schema.withConstructorDefault(Effect.succeed("")),
	),
	platform_triggers: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("")),
		Schema.withConstructorDefault(Effect.succeed("")),
	),
	polling: Schema.String.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("")),
		Schema.withConstructorDefault(Effect.succeed("")),
	),
})
export type AutomationDraftDefinition = typeof AutomationDraftDefinition.Type

export type StoredDraftEnvelope =
	| { readonly status: "empty"; readonly revision: number }
	| {
			readonly status: "saved"
			readonly revision: number
			readonly base_revision: number
			readonly source_revision?: number
			readonly definition: AutomationDraftDefinition
	  }

const StoredDraftEnvelopeJson = Schema.fromJsonString(
	Schema.Union([
		Schema.Struct({
			status: Schema.Literal("empty"),
			revision: Schema.optionalKey(Schema.Finite),
		}),
		Schema.Struct({
			status: Schema.Literal("saved"),
			revision: Schema.optionalKey(Schema.Finite),
			base_revision: Schema.optionalKey(Schema.Finite),
			source_revision: Schema.optionalKey(Schema.Finite),
			definition: AutomationDraftDefinition,
		}),
	]),
)
const decodeStoredDraftEnvelope = Schema.decodeUnknownOption(StoredDraftEnvelopeJson)

export const parseStoredDraftEnvelope = (
	raw: string | null | undefined,
	baseVersion?: number,
): StoredDraftEnvelope => {
	if (raw === undefined || raw === null || raw === "") {
		return { status: "empty", revision: 0 }
	}
	const parsed = decodeStoredDraftEnvelope(raw)
	if (Option.isNone(parsed)) {
		return { status: "empty", revision: 0 }
	}
	const envelope = parsed.value
	if (envelope.status === "saved") {
		return {
			status: "saved",
			revision: envelope.revision ?? 1,
			base_revision: envelope.base_revision ?? baseVersion ?? 1,
			...(envelope.source_revision === undefined
				? {}
				: { source_revision: envelope.source_revision }),
			definition: envelope.definition,
		}
	}
	return {
		status: "empty",
		revision: envelope.revision ?? 0,
	}
}

const draftDocumentOf = (definition: AutomationDraftDefinition): AutomationDraftDocument => {
	const { agent_id, agent_version, environment_id, graph, text, schedule } = definition
	const polling = decodeAutomationPolling(definition.polling)
	return {
		name: definition.name,
		description: definition.description,
		...(agent_id === ""
			? {}
			: {
					agent: {
						type: "agent",
						id: agent_id,
						...(definition.agent_profile
							? { profile: definition.agent_profile }
							: { version: agent_version }),
					},
				}),
		...(environment_id === "" ? {} : { environment_id }),
		...(text === null
			? {}
			: { initial_events: [{ type: "user.message", content: [{ type: "text", text }] }] }),
		schedule: publicSchedule(schedule),
		...(graph === "" ? {} : graphOfSnapshot(graph)),
		...sessionInputsOfSnapshot(definition.session_inputs || undefined),
		platform_triggers: decodePlatformAutomationConfig(definition.platform_triggers),
		...(polling === undefined ? {} : { polling }),
	}
}

export const draftDefinitionOfVersion = (
	version: AutomationVersionRecord,
): AutomationDraftDefinition => ({
	name: version.name,
	description: version.description,
	agent_id: version.agent_id,
	agent_version: version.agent_version,
	agent_profile: version.agent_profile ?? null,
	environment_id: version.environment_id,
	text: version.text === "" ? null : version.text,
	schedule: parseAutomationScheduleJson(version.schedule_json),
	session_inputs:
		version.session_inputs_json === "" || version.session_inputs_json === "{}"
			? ""
			: version.session_inputs_json,
	graph: version.graph_json,
	platform_triggers: version.platform_config_json ?? "",
	polling: version.polling_json ?? "",
})

export const emptyDraft = (
	automation_id: AutomationId,
	revision: number,
): AutomationDraftResource => ({
	type: "automation_draft",
	automation_id,
	revision,
	draft: { status: "empty" },
})

export const savedDraft = (
	automation_id: AutomationId,
	revision: number,
	base_revision: number,
	definition: AutomationDraftDefinition,
	source_revision?: number,
): AutomationDraftResource => ({
	type: "automation_draft",
	automation_id,
	revision,
	draft: {
		status: "saved",
		base_revision,
		...(source_revision === undefined ? {} : { source_revision }),
		definition: draftDocumentOf(definition),
	},
})
