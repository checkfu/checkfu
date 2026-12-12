import type { AgentHarness } from "../Protocol/HarnessIds.ts"
import { MAX_MODEL_OUTPUT_TOKENS, MAX_TOOL_CALLS_PER_TURN } from "../Protocol/Limits.ts"

export type HarnessHost = "durable-object"
export type HarnessStatus = "active"

export interface NativeHarnessCapabilities {
	readonly tools: boolean
	readonly skills: "native" | "prompt"
	readonly instructions: "native" | "prompt"
	readonly web: "none" | "provider" | "local" | "both"
	readonly subagents: boolean
}

export interface HarnessCapability {
	readonly status: HarnessStatus
	readonly host: HarnessHost
	readonly native: NativeHarnessCapabilities
	readonly detachedWait: "exact" | "note"
	readonly images: {
		readonly user: boolean
		readonly toolResult: boolean
		readonly mcp: "inline-for-vision-model" | "workspace-file"
	}
	readonly subagents: boolean
	readonly effort: false | "model" | "engine" | "endpoint" | "chat-gateway"
	readonly reasoningText: boolean
	readonly parallelTools: boolean
	readonly toolCallsPerTurn: number
	readonly toolCallOverflow: "reject-waiting-call" | "tool-error" | "fail-turn"
	readonly crossTurnToolHistory: boolean
	readonly stepReattach: boolean | "not-applicable"
	readonly outputCap: { readonly kind: "model" | "configured"; readonly maximumTokens: number }
}

export const harnessCapabilities = {
	pi: {
		status: "active",
		host: "durable-object",
		native: {
			tools: false,
			skills: "prompt",
			instructions: "prompt",
			web: "none",
			subagents: false,
		},
		detachedWait: "exact",
		images: {
			user: true,
			toolResult: true,
			mcp: "workspace-file",
		},
		subagents: true,
		effort: "model",
		reasoningText: true,
		parallelTools: true,
		toolCallsPerTurn: MAX_TOOL_CALLS_PER_TURN,
		toolCallOverflow: "reject-waiting-call",
		crossTurnToolHistory: true,
		stepReattach: "not-applicable",
		outputCap: { kind: "configured", maximumTokens: MAX_MODEL_OUTPUT_TOKENS },
	},
} as const satisfies Record<AgentHarness, HarnessCapability>

export const chatGatewayEffortFormat = (_harness: AgentHarness): "standard" => "standard"
