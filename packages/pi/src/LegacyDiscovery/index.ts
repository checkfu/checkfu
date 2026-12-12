export {
	LEGACY_DISCLOSURE_UNAVAILABLE,
	legacyConnectorDeclarations,
	legacyDescribeTool,
	legacySearchPage,
	savedSearchDeclaration,
} from "./Catalog.ts"
export type { LegacyConnectorDiscovery } from "./Catalog.ts"

export {
	SAVED_CONNECTOR_SEARCH_EXTENSION,
	createPiLegacyMcpSupport,
	deferSavedTurnCompaction,
	projectSavedToolResult,
	savedCatalogProjectionFor,
	takeLegacySearchExtension,
	uninstallLegacySearchExtension,
	withholdSavedConnectorResult,
} from "./Pi.ts"
export type { SavedConnectorResultProjection } from "./Pi.ts"
