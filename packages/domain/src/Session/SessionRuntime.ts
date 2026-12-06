import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { SessionAgentOverrides } from "@checkfu/sdk/Schemas"
import type { SessionRuntime } from "@checkfu/sdk/Schemas"
export {
	SessionAgentOverrides,
	SessionRuntime,
	SessionRuntimeSelection,
} from "@checkfu/sdk/Schemas"

export const sameSessionRuntime = (
	left: SessionRuntime | undefined,
	right: SessionRuntime | undefined,
) =>
	left === right ||
	(left?.generation === right?.generation &&
		left?.harness === right?.harness &&
		left?.model.id === right?.model.id)

export const SessionOverridesText = Schema.String

const overridesJson = Schema.fromJsonString(SessionAgentOverrides)
const encodeOverrides = Schema.encodeOption(overridesJson)
const readOverrides = Schema.decodeOption(overridesJson)

export const encodeSessionOverrides = (overrides: SessionAgentOverrides): string | undefined =>
	Object.values(overrides).every((value) => value === undefined)
		? undefined
		: Option.getOrUndefined(encodeOverrides(overrides))

export const decodeSessionOverrides = (
	text: string | undefined,
): SessionAgentOverrides | undefined =>
	text === undefined ? undefined : Option.getOrUndefined(readOverrides(text))

export const sessionToolConfiguration = <S, T>(
	agent: { readonly mcp_servers: S; readonly tools: T },
	overrides: { readonly mcp_servers?: S; readonly tools?: T } | undefined,
) => ({
	mcp_servers: overrides?.mcp_servers ?? agent.mcp_servers,
	tools: overrides?.tools ?? agent.tools,
})
