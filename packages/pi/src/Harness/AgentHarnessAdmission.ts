import type { AgentHarness } from "../Protocol/HarnessIds.ts"
import { resolveModelSpecifier } from "../Providers/Catalog.ts"
import type { ProviderSpec, ResolvedModelSpecifier } from "../Providers/Catalog.ts"

export const harnessModelProvider = (
	_harness: AgentHarness,
	provider: string,
	_modelId?: string,
	_customProviders?: ReadonlyArray<ProviderSpec>,
): string => provider

export const supportsHarnessModel = (
	harness: AgentHarness,
	model: ResolvedModelSpecifier | null,
	_customProviders?: ReadonlyArray<ProviderSpec>,
): boolean => harness === "pi" && model !== null

export const resolveHarnessModel = (
	_harness: AgentHarness,
	specifier: string,
	customProviders?: ReadonlyArray<ProviderSpec>,
): ResolvedModelSpecifier | null =>
	resolveModelSpecifier(specifier, customProviders === undefined ? undefined : { customProviders })

export const managedModelToolConflict = (
	_harness: AgentHarness,
	_modelId: string,
	_hasTools?: boolean,
): string | undefined => undefined
