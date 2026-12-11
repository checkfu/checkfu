import { builtinToolsOf } from "@checkfu/domain/Mcp"
import type { AgentVersionSnapshot } from "@checkfu/domain/Agent"
import { resolveHarnessModel } from "@checkfu/harnesses/providers"
import type { ProviderSpec } from "@checkfu/harnesses/providers"
import type { SubagentAgent } from "@checkfu/harnesses/session-protocol"
import { AgentEffort } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { resolveCatalogModel } from "../Pi/PiCatalog.ts"

export const MAX_SUBAGENT_NAME_LENGTH = 64
const MAX_SUBAGENT_DESCRIPTION_LENGTH = 1024

export const MAX_PARALLEL_CHILD_SESSIONS = 16
export const CHILD_BRANCH_PREFIX = "refs/heads/sub/"

export const ACTIVE_CHILD_HARNESSES = [
	"pi",
	"claude-code",
	"codex",
	"opencode",
	"deepseek",
] as const

export type ActiveChildHarness = (typeof ACTIVE_CHILD_HARNESSES)[number]

const ACTIVE_CHILD_HARNESS_SET: ReadonlySet<string> = new Set(ACTIVE_CHILD_HARNESSES)

export const isActiveChildHarness = (value: string): value is ActiveChildHarness =>
	ACTIVE_CHILD_HARNESS_SET.has(value)

export const childBranchRef = (childSessionId: string): string => {
	const trimmed = childSessionId.trim()
	if (trimmed.length === 0 || trimmed.includes("/") || trimmed.includes("..")) {
		throw new Error(
			`Invalid child session ID for lineage branch: ${JSON.stringify(childSessionId)}`,
		)
	}
	return `${CHILD_BRANCH_PREFIX}${trimmed}`
}

export class ChildSessionSpawnError extends Error {
	readonly code: "nested_child_forbidden" | "child_parallel_limit_reached" | "unsupported_harness"

	constructor(
		code: "nested_child_forbidden" | "child_parallel_limit_reached" | "unsupported_harness",
		message: string,
	) {
		super(message)
		this.name = "ChildSessionSpawnError"
		this.code = code
	}
}

export const assertCanSpawnChildSession = (input: {
	readonly parentIsChildSession: boolean
	readonly activeChildrenCount: number
	readonly maxParallel?: number
	readonly harness?: string
}): void => {
	if (input.parentIsChildSession) {
		throw new ChildSessionSpawnError(
			"nested_child_forbidden",
			"Nested child sessions are not allowed; only top-level sessions may spawn child sessions.",
		)
	}
	const limit = input.maxParallel ?? MAX_PARALLEL_CHILD_SESSIONS
	if (input.activeChildrenCount >= limit) {
		throw new ChildSessionSpawnError(
			"child_parallel_limit_reached",
			`Parallel child session limit reached (${limit}). Wait for an active child session to finish before spawning another.`,
		)
	}
	if (input.harness !== undefined && !isActiveChildHarness(input.harness)) {
		throw new ChildSessionSpawnError(
			"unsupported_harness",
			`Harness ${JSON.stringify(input.harness)} is not active for child sessions.`,
		)
	}
}

export interface CrossHarnessChildSpec {
	readonly harness: ActiveChildHarness
	readonly childSessionId: string
	readonly branchRef: string
	readonly agent: SubagentAgent
}

const isAgentEffort = Schema.is(AgentEffort)

export const subagentAgentOf = (
	listed: Pick<AgentVersionSnapshot, "name" | "description" | "system" | "model" | "tools">,
	customProviders: ReadonlyArray<ProviderSpec>,
	harness: ActiveChildHarness = "pi",
): SubagentAgent | null => {
	const target = resolveHarnessModel(
		harness,
		listed.model.id,
		resolveCatalogModel(listed.model.id, customProviders),
		customProviders,
	)
	if (target === null) {
		return null
	}
	const builtins = builtinToolsOf(listed.tools)
	return {
		name: listed.name,
		...(listed.description === null
			? {}
			: { description: listed.description.slice(0, MAX_SUBAGENT_DESCRIPTION_LENGTH) }),
		system: listed.system,
		provider: target.provider,
		modelId: target.modelId,
		...(listed.model.provider_credential_id === ""
			? {}
			: { modelCredentialId: listed.model.provider_credential_id }),
		...(isAgentEffort(listed.model.effort) ? { effort: listed.model.effort } : {}),
		...(builtins === undefined ? {} : { builtins }),
	}
}

export const buildCrossHarnessChildSpec = (input: {
	readonly childSessionId: string
	readonly parentIsChildSession: boolean
	readonly activeChildrenCount: number
	readonly harness: string
	readonly listed: Pick<AgentVersionSnapshot, "name" | "description" | "system" | "model" | "tools">
	readonly customProviders: ReadonlyArray<ProviderSpec>
	readonly maxParallel?: number
}): CrossHarnessChildSpec | null => {
	assertCanSpawnChildSession({
		parentIsChildSession: input.parentIsChildSession,
		activeChildrenCount: input.activeChildrenCount,
		harness: input.harness,
		...(input.maxParallel === undefined ? {} : { maxParallel: input.maxParallel }),
	})
	if (!isActiveChildHarness(input.harness)) {
		return null
	}
	const agent = subagentAgentOf(input.listed, input.customProviders, input.harness)
	if (agent === null) {
		return null
	}
	return {
		harness: input.harness,
		childSessionId: input.childSessionId,
		branchRef: childBranchRef(input.childSessionId),
		agent,
	}
}
