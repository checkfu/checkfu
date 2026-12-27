import * as Limits from "@checkfu/sdk/Limits"
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "../Incoming/Inbound.ts"
import { browserEnabled } from "../Pi/PiBrowserBindings.ts"

/** What this release can do on every deployment. A name is never removed or renamed. */
const RELEASE_CAPABILITIES = [
	"activity",
	"activity_export",
	"agent_keys",
	"artifact_write_mount",
	"audit_filters",
	"batch_runs",
	"checkout_pull_request",
	"context_report",
	"decisions",
	"deferred_tools",
	"fork_overrides",
	"history_stores",
	"input_steering",
	"mcp_elicitation",
	"model_fallbacks",
	"repeating_messages",
	"run_budget",
	"runner_mounts",
	"self_hosted_runners",
	"session_agent_version",
	"session_commands",
	"session_connect",
	"session_effort",
	"session_processes",
	"session_runtime",
	"session_settled",
	"sparse_checkout",
	"stateless_runs",
	"subagent_events",
	"thinking_text",
	"tool_call_limit",
	"turn_cost",
	"vault_tool_calls",
	"workspace_edit",
	"workspace_models",
	"workspace_write",
]

/** What a deployment with channels switched on can do. */
const CHANNEL_CAPABILITIES = [
	"channel_agent_updates",
	"channel_files",
	"channel_pairing",
	"channels",
	"mcp_events",
]

/** What a deployment turns on in its configuration. */
const deploymentCapabilities = Effect.gen(function* () {
	const inbound = yield* Config.option(Config.String(INBOUND_REGISTRATION_ORIGIN_ENV)).pipe(
		Effect.orDie,
	)
	return [
		...((yield* browserEnabled) ? ["browser"] : []),
		...(Option.isSome(inbound) ? CHANNEL_CAPABILITIES : []),
	]
})

export const capabilities = Effect.gen(function* () {
	const revision = yield* Config.option(Config.String("CHECKFU_DEPLOY_SOURCE_REVISION")).pipe(
		Effect.orDie,
	)
	return {
		type: "capabilities" as const,
		revision: Option.getOrNull(revision),
		capabilities: [...RELEASE_CAPABILITIES, ...(yield* deploymentCapabilities)].sort(),
		limits: {
			events_per_request: Limits.MAX_SESSION_EVENTS_PER_BATCH,
			file_bytes: Limits.MAX_FILE_BYTES,
			message_images: Limits.MAX_MESSAGE_IMAGES,
			message_text_length: Limits.MAX_MESSAGE_TEXT_LENGTH,
			queued_messages: Limits.MAX_PENDING_USER_MESSAGES,
			scheduled_messages: Limits.MAX_SCHEDULED_USER_MESSAGES,
			tool_calls_per_turn: Limits.MAX_TOOL_CALLS_PER_TURN,
		},
	}
})
