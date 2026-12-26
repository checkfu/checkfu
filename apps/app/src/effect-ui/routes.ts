import { Route } from "effect/ui"
import { Schema } from "effect"

export const WebhookDeliveryStatus = Schema.Literals(["pending", "succeeded", "failed", "skipped"])
const optionalText = Schema.optional(Schema.String)
const optionalTextKey = Schema.optionalKey(Schema.String)
const artifactSetupSearch = {
	artifact: optionalTextKey,
	artifact_version: optionalTextKey,
	artifact_use: optionalTextKey,
}
export type ArtifactSetupSearch = Schema.Struct<typeof artifactSetupSearch>["Type"]
export const automationMountSearch = {
	file: optionalTextKey,
	...artifactSetupSearch,
	memory_store: optionalTextKey,
}
const page = optionalText
const catalogSearch = { page, include_archived: optionalTextKey, name: optionalTextKey }
export const WorkspaceRunHistorySearch = Schema.Struct({
	status: Schema.optionalKey(Schema.Literals(["failed", "waiting", "succeeded"])),
	automation_id: optionalTextKey,
})
export const RunIndexSearch = Schema.Struct({
	status: Schema.optionalKey(Schema.Literals(["completed", "failed", "stopped"])),
	agent_id: optionalTextKey,
	agent_version: optionalTextKey,
	error_type: optionalTextKey,
	within: Schema.optionalKey(Schema.Literal("30d")),
})
export const IssueSearch = Schema.Struct({
	status: Schema.optionalKey(Schema.Literals(["open", "resolved", "ignored"])),
	agent_id: optionalTextKey,
	agent_version: optionalTextKey,
})
const runHistorySearch = { runs: optionalTextKey, page: optionalTextKey, from: optionalTextKey }
export const SessionHistorySearch = Schema.Struct({
	page,
	status: optionalText,
	title: optionalTextKey,
	include_archived: optionalTextKey,
})
export const NewSessionSearch = Schema.Struct({
	from_session: optionalTextKey,
	mcp_accounts: optionalTextKey,
	...automationMountSearch,
	agent: optionalTextKey,
	agent_version: optionalTextKey,
	environment: optionalTextKey,
	from: optionalTextKey,
})
export const IntegrationCatalogFilters = Schema.Struct({
	category: optionalText,
	q: optionalText,
	setup: optionalText,
})

const idParams = { id: Schema.String }

export const DashboardRoute = Route.union({
	Home: Route.make("/"),
	SwitchWorkspace: Route.make("/workspace-switch"),
	SignIn: Route.make("/sign-in", { search: { redirect: optionalText } }),
	Sessions: Route.make("/sessions", {
		search: {
			...SessionHistorySearch.fields,
			agent: optionalTextKey,
			agent_version: optionalTextKey,
		},
	}),
	NewSession: Route.make("/sessions/new", {
		search: NewSessionSearch.fields,
	}),
	SessionDetail: Route.make("/sessions/:sessionId", {
		params: { sessionId: Schema.String },
		search: {
			details: optionalTextKey,
			from: optionalTextKey,
			request: optionalTextKey,
			review: optionalTextKey,
			tool: optionalTextKey,
			turn: optionalTextKey,
		},
	}),
	Agents: Route.make("/agents", { search: catalogSearch }),
	NewAgent: Route.make("/agents/new", {
		search: { connection: optionalTextKey, server: optionalTextKey, api: optionalTextKey },
	}),
	AgentDetail: Route.make("/agents/:id", {
		params: idParams,
		search: {
			version: optionalText,
			compare: optionalTextKey,
			view: optionalTextKey,
			connection: optionalTextKey,
			channel: optionalTextKey,
			channel_type: optionalTextKey,
			from: optionalTextKey,
			...SessionHistorySearch.fields,
		},
	}),
	Environments: Route.make("/environments", { search: catalogSearch }),
	Automations: Route.make("/automations", { search: catalogSearch }),
	WorkflowApprovals: Route.make("/automations/approvals"),
	Runs: Route.make("/runs", { search: RunIndexSearch.fields }),
	Issues: Route.make("/issues", { search: IssueSearch.fields }),
	Evals: Route.make("/evals"),
	EvalSet: Route.make("/evals/:id", { params: idParams }),
	EvalRun: Route.make("/evals/:id/runs/:run", {
		params: { id: Schema.String, run: Schema.String },
		search: { with: optionalTextKey },
	}),
	WorkspaceWorkflowRuns: Route.make("/automations/runs", {
		search: WorkspaceRunHistorySearch.fields,
	}),
	NewAutomation: Route.make("/automations/new", {
		search: {
			from_session: optionalTextKey,
			source: optionalTextKey,
			poll_source: optionalTextKey,
			environment: optionalTextKey,
			mode: Schema.optionalKey(Schema.Literal("recipes")),
			...automationMountSearch,
		},
	}),
	Automation: Route.make("/automations/:id", {
		params: idParams,
		search: {
			version: optionalTextKey,
			run: optionalTextKey,
			draft: Schema.optionalKey(Schema.Literal("1")),
			poll_source: optionalTextKey,
			...runHistorySearch,
		},
	}),
	AutomationRun: Route.make("/automations/:id/runs/:run", {
		params: { id: Schema.String, run: Schema.String },
		search: runHistorySearch,
	}),
	Files: Route.make("/files", {
		search: {
			filename: optionalTextKey,
			from: optionalTextKey,
			session_id: optionalTextKey,
			file: optionalTextKey,
		},
	}),
	Artifacts: Route.make("/artifacts", { search: { page, name: optionalTextKey } }),
	NewArtifact: Route.make("/artifacts/new", {
		search: { file: optionalTextKey },
	}),
	NewSkill: Route.make("/artifacts/new-skill"),
	ArtifactDetail: Route.make("/artifacts/:id", {
		params: idParams,
		search: { version: optionalText, path: optionalText, from: optionalTextKey },
	}),
	Memory: Route.make("/memory-stores", { search: catalogSearch }),
	NewEnvironment: Route.make("/environments/new"),
	Environment: Route.make("/environments/:id", {
		params: idParams,
		search: { from: optionalTextKey },
	}),
	Vaults: Route.make("/vaults", {
		search: {
			page,
			include_archived: optionalTextKey,
			provider: optionalTextKey,
			connector: optionalTextKey,
		},
	}),
	NewVault: Route.make("/vaults/new", {
		search: { connector: optionalTextKey, server: optionalTextKey },
	}),
	VaultDetail: Route.make("/vaults/:vaultId", {
		params: { vaultId: Schema.String },
		search: {
			connector: optionalTextKey,
			server: optionalTextKey,
			credential: optionalTextKey,
			from: optionalTextKey,
		},
	}),
	NewMemoryStore: Route.make("/memory-stores/new"),
	MemoryStore: Route.make("/memory-stores/:store", {
		params: { store: Schema.String },
		search: { folder: optionalTextKey },
	}),
	MemoryEntry: Route.make("/memory-stores/:store/memories/:id", {
		params: { store: Schema.String, id: Schema.String },
		search: { folder: optionalTextKey },
	}),
	Integrations: Route.make("/integrations", {
		search: {
			view: optionalTextKey,
			credential: optionalTextKey,
			channel: optionalTextKey,
			channel_id: optionalTextKey,
			source: optionalTextKey,
			automation: optionalTextKey,
			...IntegrationCatalogFilters.fields,
		},
	}),
	ApiKeys: Route.make("/api-keys", { search: { include_archived: optionalTextKey } }),
	Models: Route.make("/models", { search: { provider: optionalTextKey } }),
	Budgets: Route.make("/budgets"),
	Usage: Route.make("/usage", { search: { days: optionalTextKey } }),
	SignIns: Route.make("/browser-sessions"),
	Members: Route.make("/members"),
	Traces: Route.make("/traces"),
	Webhooks: Route.make("/webhooks"),
	Webhook: Route.make("/webhooks/:endpoint", {
		params: { endpoint: Schema.String },
		search: { status: Schema.optionalKey(WebhookDeliveryStatus) },
	}),
	WebhookDelivery: Route.make("/webhooks/:endpoint/deliveries/:delivery", {
		params: { endpoint: Schema.String, delivery: Schema.String },
	}),
	NotFound: Route.make("/*"),
})
export type DashboardRoute = typeof DashboardRoute.Type

export const coreRouteDefinitions = () => {
	const { Home: _home, SignIn: _signIn, NotFound: _notFound, ...core } = DashboardRoute.routes
	return core
}
export type CoreRouteTag = keyof ReturnType<typeof coreRouteDefinitions>
export type CoreRoute = Extract<DashboardRoute, { readonly _tag: CoreRouteTag }>

export const isCoreRoute = (route: { readonly _tag: string }): route is CoreRoute =>
	route._tag !== "Home" &&
	route._tag !== "SignIn" &&
	route._tag !== "NotFound" &&
	route._tag in DashboardRoute.routes
