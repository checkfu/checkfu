import { EnvironmentNetworking, NonEmptyString, PositiveInt } from "../Protocol/ProtocolSchemas.ts"
import * as Schema from "effect/Schema"
import { CredentialReference } from "../Providers/Credentials.ts"
import { BuiltinTools } from "../Protocol/BuiltinTools.ts"
import { Subagents } from "../Protocol/Subagents.ts"
import { TurnModels } from "../Harness/TurnContract.ts"

/** Schema describing an admitted Pi turn execution context. */
export const PiAdmittedExecution = Schema.Struct({
	turn: PositiveInt,
	operationId: NonEmptyString,
	segment: PositiveInt,
	modelCredential: Schema.optionalKey(
		Schema.Struct({
			id: CredentialReference,
			provider: NonEmptyString,
		}),
	),
	builtins: Schema.optionalKey(BuiltinTools),
	subagents: Schema.optionalKey(Subagents),
	networking: Schema.optionalKey(EnvironmentNetworking),
	streamIdleTimeoutSeconds: Schema.optionalKey(PositiveInt),
	maxIdenticalToolCalls: Schema.optionalKey(PositiveInt),
	maxToolCalls: Schema.optionalKey(PositiveInt),
	turnModels: Schema.optionalKey(TurnModels),
	scriptsEndAtMs: Schema.optionalKey(PositiveInt),
})
/** Decoded execution context for an admitted Pi turn. */
export type PiAdmittedExecution = typeof PiAdmittedExecution.Type

/** Storage key holding the active MCP turn state in session KV. */
export const MCP_TURN_KEY = "mcp-turn"
