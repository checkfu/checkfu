import type { AutomationCriteria } from "@checkfu/sdk/Schemas"

export const criteriaArtifactRead = (source: NonNullable<AutomationCriteria["source"]>) => ({
	type: "artifact" as const,
	action: "read" as const,
	artifact_id: source.artifact_id,
	path: source.path,
	then: { out: null, missing: null, error: null },
})
