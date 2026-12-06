import { builtinToolsOf } from "@checkfu/domain/Mcp/McpServers"
import type { AgentVersionSnapshot } from "@checkfu/domain/Agent/AgentVersionByNumberView.view"
import { resolveHarnessModel } from "@checkfu/harnesses/providers"
import type { ProviderSpec } from "@checkfu/harnesses/providers"
import type { SubagentAgent } from "@checkfu/harnesses/session-protocol"
import { AgentEffort } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { resolveCatalogModel } from "../Pi/PiCatalog.ts"

export const MAX_SUBAGENT_NAME_LENGTH = 64
const MAX_SUBAGENT_DESCRIPTION_LENGTH = 1024

const isAgentEffort = Schema.is(AgentEffort)

export const subagentAgentOf = (
	listed: Pick<AgentVersionSnapshot, "name" | "description" | "system" | "model" | "tools">,
	customProviders: ReadonlyArray<ProviderSpec>,
): SubagentAgent | null => {
	const target = resolveHarnessModel(
		"pi",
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
