import { normalizeAgentCreateBody } from "@checkfu/sdk/AgentInput"
import type { CreateAgentBody } from "@checkfu/sdk/Api"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"

export const resourceKinds = ["agent", "environment", "memory_store", "vault"] as const
export type ResourceKind = (typeof resourceKinds)[number]

export const maxProjectSourceBytes = 2 * 1024 * 1024

export const canonicalProjectJson = canonicalJson

export const agentProjectDefinition = (body: CreateAgentBody) => ({
	kind: "agent" as const,
	body: normalizeAgentCreateBody(body),
})
