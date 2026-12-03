import { Route } from "@effect/ui"
import { Schema } from "effect"

const page = Schema.optional(Schema.String)
const runHistorySearch = { runs: Schema.optionalKey(Schema.String) }
export const SessionHistorySearch = Schema.Struct({
	page,
	status: Schema.optional(Schema.String),
	title: Schema.optionalKey(Schema.String),
})
export const IntegrationCatalogFilters = Schema.Struct({
	category: Schema.optional(Schema.String),
	q: Schema.optional(Schema.String),
	setup: Schema.optional(Schema.String),
})

export const DashboardRoute = Route.union({
	Home: Route.make("/"),
	SignIn: Route.make("/sign-in", { search: { redirect: Schema.optional(Schema.String) } }),
	Sessions: Route.make("/sessions", {
		search: {
			...SessionHistorySearch.fields,
			agent: Schema.optionalKey(Schema.String),
			agent_version: Schema.optionalKey(Schema.String),
		},
	}),
	NewSession: Route.make("/sessions/new", {
		search: {
			file: Schema.optionalKey(Schema.String),
			agent: Schema.optionalKey(Schema.String),
			agent_version: Schema.optionalKey(Schema.String),
			environment: Schema.optionalKey(Schema.String),
		},
	}),
	SessionDetail: Route.make("/sessions/:sessionId", {
		params: { sessionId: Schema.String },
		search: { details: Schema.optionalKey(Schema.String), from: Schema.optionalKey(Schema.String) },
	}),
	Agents: Route.make("/agents", { search: { page } }),
	NewAgent: Route.make("/agents/new"),
	AgentDetail: Route.make("/agents/:id", {
		params: { id: Schema.String },
		search: {
			version: Schema.optional(Schema.String),
			view: Schema.optionalKey(Schema.String),
			...SessionHistorySearch.fields,
		},
	}),
	Environments: Route.make("/environments", { search: { page } }),
	Automations: Route.make("/automations", { search: { page } }),
	NewAutomation: Route.make("/automations/new", {
		search: {
			from_session: Schema.optionalKey(Schema.String),
			source: Schema.optionalKey(Schema.String),
		},
	}),
	Automation: Route.make("/automations/:id", {
		params: { id: Schema.String },
		search: runHistorySearch,
	}),
	AutomationRun: Route.make("/automations/:id/runs/:run", {
		params: { id: Schema.String, run: Schema.String },
		search: runHistorySearch,
	}),
	Files: Route.make("/files", {
		search: {
			filename: Schema.optionalKey(Schema.String),
			file: Schema.optionalKey(Schema.String),
		},
	}),
	Artifacts: Route.make("/artifacts", { search: { page } }),
	NewArtifact: Route.make("/artifacts/new", {
		search: { file: Schema.optionalKey(Schema.String) },
	}),
	ArtifactDetail: Route.make("/artifacts/:id", {
		params: { id: Schema.String },
		search: { version: Schema.optional(Schema.String), path: Schema.optional(Schema.String) },
	}),
	Memory: Route.make("/memory-stores", { search: { page } }),
	NewEnvironment: Route.make("/environments/new"),
	Environment: Route.make("/environments/:id", { params: { id: Schema.String } }),
	Vaults: Route.make("/vaults", {
		search: {
			page,
			provider: Schema.optionalKey(Schema.String),
			connector: Schema.optionalKey(Schema.String),
		},
	}),
	NewVault: Route.make("/vaults/new", { search: { connector: Schema.optionalKey(Schema.String) } }),
	VaultDetail: Route.make("/vaults/:vaultId", {
		params: { vaultId: Schema.String },
		search: { connector: Schema.optionalKey(Schema.String) },
	}),
	NewMemoryStore: Route.make("/memory-stores/new"),
	MemoryStore: Route.make("/memory-stores/:store", {
		params: { store: Schema.String },
		search: { folder: Schema.optionalKey(Schema.String) },
	}),
	MemoryEntry: Route.make("/memory-stores/:store/memories/:id", {
		params: { store: Schema.String, id: Schema.String },
		search: { folder: Schema.optionalKey(Schema.String) },
	}),
	Integrations: Route.make("/integrations", {
		search: {
			view: Schema.optionalKey(Schema.String),
			source: Schema.optionalKey(Schema.String),
			automation: Schema.optionalKey(Schema.String),
			...IntegrationCatalogFilters.fields,
		},
	}),
	Webhooks: Route.make("/webhooks"),
	Webhook: Route.make("/webhooks/:endpoint", { params: { endpoint: Schema.String } }),
	WebhookDelivery: Route.make("/webhooks/:endpoint/deliveries/:delivery", {
		params: { endpoint: Schema.String, delivery: Schema.String },
	}),
	NotFound: Route.make("/*"),
})
export type DashboardRoute = typeof DashboardRoute.Type
