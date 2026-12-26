import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import { isDefaultSessionInputs } from "../Session/SessionInputs.ts"
import { AgentId } from "@checkfu/domain/Agent"
import { EnvironmentId } from "@checkfu/domain/Environment"
import { MAX_MESSAGE_TEXT_LENGTH, MessageText } from "@checkfu/domain/Session"
import {
	AutomationSessionInputs,
	NO_SESSION_INPUTS,
	decodeSessionInputs,
	encodeSessionInputs,
} from "@checkfu/domain/Automation"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { normalizeFileMount } from "@checkfu/sdk/PathSegment"
import { namesBranchByRef } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import type { HandlerError, UpdateAutomationBody } from "./Api.ts"
import { reject } from "./HttpHelpers.ts"

export const agentOf = (
	agent: string | { readonly id: string; readonly version?: number | undefined },
) =>
	Effect.gen(function* () {
		const raw = typeof agent === "string" ? agent : agent.id
		const agent_id = Schema.decodeOption(AgentId)(raw)
		if (Option.isNone(agent_id)) {
			return yield* reject(404, `Agent ${raw} not found.`, { resource_id: raw })
		}
		return {
			agent_id: agent_id.value,
			agent_version: typeof agent === "string" ? null : (agent.version ?? null),
		}
	})

export const environmentOf = (raw: string) =>
	Effect.gen(function* () {
		const environment_id = Schema.decodeOption(EnvironmentId)(raw)
		if (Option.isNone(environment_id)) {
			return yield* reject(404, `Environment ${raw} not found.`, { resource_id: raw })
		}
		return environment_id.value
	})

export const textOf = (
	events: ReadonlyArray<{
		readonly content: ReadonlyArray<{ readonly text: string }>
	}>,
) =>
	Schema.decodeEffect(MessageText)(
		events
			.flatMap((event) => event.content)
			.map((block) => block.text)
			.join("\n"),
	).pipe(
		Effect.catch(() =>
			reject(
				400,
				`initial_events combined text must be between 1 and ${MAX_MESSAGE_TEXT_LENGTH} characters.`,
			),
		),
	)

type SessionInputsPayload = Pick<
	UpdateAutomationBody,
	| "resources"
	| "vault_ids"
	| "mcp_server_credentials"
	| "machine_credentials"
	| "custom_tools"
	| "approvals"
>

export const givesSessionInputs = (payload: SessionInputsPayload) =>
	[
		payload.resources,
		payload.vault_ids,
		payload.mcp_server_credentials,
		payload.machine_credentials,
		payload.custom_tools,
		payload.approvals,
	].some((given) => given !== undefined)

/** Refuses a new branch named with refs/heads/; the stored form still reads one that was saved before. */
export const requireBranchNames = (resources: AutomationSessionInputs["resources"]) =>
	resources.some(
		(resource) => resource.type === "github_repository" && namesBranchByRef(resource.checkout),
	)
		? reject(400, "Expected a branch name without refs/heads/, such as main")
		: Effect.void

export const sessionInputsOf = (payload: SessionInputsPayload, current: AutomationSessionInputs) =>
	Schema.decodeEffect(AutomationSessionInputs)({
		resources:
			payload.resources?.map((resource) =>
				resource.type === "file" ? normalizeFileMount(resource) : resource,
			) ?? current.resources,
		vault_ids: payload.vault_ids ?? current.vault_ids,
		mcp_server_credentials: payload.mcp_server_credentials ?? current.mcp_server_credentials,
		machine_credentials: payload.machine_credentials ?? current.machine_credentials,
		custom_tools: payload.custom_tools ?? current.custom_tools,
		approvals: payload.approvals ?? current.approvals,
	}).pipe(Effect.catchTag("SchemaError", (error) => reject(400, requestSchemaMessage(error))))

export { isDefaultSessionInputs }

export const sessionInputsOfSnapshot = (text: string | undefined): AutomationSessionInputs =>
	text === undefined
		? NO_SESSION_INPUTS
		: Option.getOrThrowWith(
				decodeSessionInputs(text),
				() => new Error("The automation's stored session inputs cannot be read."),
			)

export const storedSessionInputs = (
	inputs: AutomationSessionInputs,
): Effect.Effect<{ readonly session_inputs?: string }, HandlerError> => {
	if (isDefaultSessionInputs(inputs)) {
		return Effect.succeed({})
	}
	const session_inputs = encodeSessionInputs(inputs)
	return session_inputs === undefined
		? reject(400, "The automation's resources and credentials are too long to store.")
		: Effect.succeed({ session_inputs })
}

export const sameSessionInputs = (left: AutomationSessionInputs, right: AutomationSessionInputs) =>
	JSON.stringify(left) === JSON.stringify(right)
