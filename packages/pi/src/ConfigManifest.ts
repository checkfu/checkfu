/**
 * Single source of truth for every secret, environment variable, and platform
 * binding read by Checkfu's Cloudflare Workers.
 *
 * `apps/api/test/ConfigManifest.test.ts` enforces bidirectionally that:
 *   1. No Worker source file reads an unlisted secret, env var, or binding.
 *   2. Every entry declared here is actually read or bound by Worker code.
 *
 * `checkfu deploy` and `checkfu doctor` consume this manifest directly.
 */

export type WorkerTarget =
	| "ApiWorker"
	| "PiHarnessWorker"
	| "TenantWorker"
	| "RepoWorker"
	| "CodemodeSandboxWorker"
	| "McpWorker"

export type WorkerConfigKind = "secret" | "var" | "binding"

export type WorkerConfigCategory =
	| "auth"
	| "provider"
	| "deploy"
	| "runtime"
	| "local_dev"
	| "durable_object"
	| "storage"
	| "service"
	| "platform"

export interface WorkerConfigEntry {
	readonly name: string
	readonly kind: WorkerConfigKind
	readonly required: boolean
	readonly category: WorkerConfigCategory
	readonly workers: ReadonlyArray<WorkerTarget>
	readonly description: string
}

export const API_KEY_SECRET_NAME = "CHECKFU_API_KEY" as const

export const WORKER_CONFIG_MANIFEST: ReadonlyArray<WorkerConfigEntry> = [
	// --- Secrets ---
	{
		name: API_KEY_SECRET_NAME,
		kind: "secret",
		required: true,
		category: "auth",
		workers: ["ApiWorker"],
		description: "Root bearer / x-api-key secret authenticating API requests.",
	},
	{
		name: "OPENAI_API_KEY",
		kind: "secret",
		required: false,
		category: "provider",
		workers: ["PiHarnessWorker"],
		description: "OpenAI API key for built-in openai provider models.",
	},
	{
		name: "ANTHROPIC_API_KEY",
		kind: "secret",
		required: false,
		category: "provider",
		workers: ["PiHarnessWorker"],
		description: "Anthropic API key for built-in anthropic provider models.",
	},
	{
		name: "OPENROUTER_API_KEY",
		kind: "secret",
		required: false,
		category: "provider",
		workers: ["PiHarnessWorker"],
		description: "OpenRouter API key for built-in openrouter provider models.",
	},
	{
		name: "CLOUDFLARE_AI_API_KEY",
		kind: "secret",
		required: false,
		category: "provider",
		workers: ["PiHarnessWorker"],
		description: "Cloudflare AI API key for HTTPS Cloudflare AI Gateway and Workers AI calls.",
	},
	{
		name: "DEEPSEEK_API_KEY",
		kind: "secret",
		required: false,
		category: "provider",
		workers: ["ApiWorker"],
		description: "Optional DeepSeek provider API key.",
	},
	{
		name: "TYPESAFE_API_KEY",
		kind: "secret",
		required: false,
		category: "provider",
		workers: ["ApiWorker"],
		description: "Optional System One judgment gateway API key.",
	},
	{
		name: "CHECKFU_WEBHOOK_EGRESS_TOKEN",
		kind: "secret",
		required: false,
		category: "runtime",
		workers: ["ApiWorker"],
		description: "Optional bearer token authenticating outbound webhook egress proxy requests.",
	},
	{
		name: "CHECKFU_VAULT_ENCRYPTION_KEYS",
		kind: "secret",
		required: false,
		category: "runtime",
		workers: ["PiHarnessWorker"],
		description:
			"Optional comma-separated vault encryption keys (newest first) used ahead of VaultEncryptionSecret for explicit key management and rotation.",
	},
	{
		name: "CHECKFU_TOKEN_SIGNING_KEYS",
		kind: "secret",
		required: false,
		category: "runtime",
		workers: ["ApiWorker"],
		description:
			"Optional comma-separated keys for Session tokens, download links and connect links. The first signs, all verify, and the word generated stands for the deployment's own secrets.",
	},
	{
		name: "TokenSigningSecret",
		kind: "secret",
		required: true,
		category: "platform",
		workers: ["ApiWorker"],
		description:
			"Alchemy-managed random secret accepted for Session tokens, download links and connect links.",
	},
	{
		name: "WebhookSigningSecret",
		kind: "secret",
		required: true,
		category: "platform",
		workers: ["ApiWorker"],
		description: "Alchemy-managed random master secret for deriving webhook signing secrets.",
	},
	{
		name: "InboundIntegrationEncryptionSecret",
		kind: "secret",
		required: true,
		category: "platform",
		workers: ["ApiWorker"],
		description: "Alchemy-managed random master secret sealing inbound integration credentials.",
	},
	{
		name: "VaultEncryptionSecret",
		kind: "secret",
		required: true,
		category: "platform",
		workers: ["PiHarnessWorker"],
		description:
			"Alchemy-managed random master secret encrypting vault secrets, OAuth grants, provider credentials, and workspace repository tokens at rest.",
	},

	// --- Environment Variables ---
	{
		name: "ALCHEMY_STAGE",
		kind: "var",
		required: false,
		category: "platform",
		workers: ["ApiWorker", "PiHarnessWorker", "TenantWorker"],
		description: "Deployment stage identifier injected by Alchemy.",
	},
	{
		name: "CHECKFU_API_DOMAIN",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["ApiWorker"],
		description: "Optional custom hostname bound to ApiWorker.",
	},
	{
		name: "CHECKFU_MCP_DOMAIN",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["McpWorker"],
		description: "Optional custom hostname bound to McpWorker.",
	},
	{
		name: "CHECKFU_JURISDICTION",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["ApiWorker", "PiHarnessWorker", "TenantWorker", "RepoWorker"],
		description: "Optional Cloudflare Durable Object and R2 jurisdiction placement.",
	},
	{
		name: "CHECKFU_LOCATION_HINT",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["ApiWorker", "PiHarnessWorker", "TenantWorker", "RepoWorker"],
		description: "Optional Cloudflare Durable Object location hint.",
	},
	{
		name: "CHECKFU_MANAGED_DEPLOYMENT",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["PiHarnessWorker"],
		description: "Enables managed deployment protections and published sandbox image resolution.",
	},
	{
		name: "CHECKFU_SANDBOX_IMAGE",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["PiHarnessWorker"],
		description: "Published Linux sandbox container image reference for SessionSandbox.",
	},
	{
		name: "CHECKFU_BROWSER_ENABLED",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["PiHarnessWorker"],
		description:
			"Set to true to bind Browser Run and a Worker Loader for agents with a browser_toolset. Needs the Workers Paid plan.",
	},
	{
		name: "CHECKFU_WORKSPACE_AGENT_SAVES",
		kind: "var",
		required: false,
		category: "runtime",
		workers: ["PiHarnessWorker"],
		description:
			"Set to false to save session workspaces on cloud machines as archives instead of through the machine's workspace agent (default true).",
	},
	{
		name: "CHECKFU_MACHINE_IDLE",
		kind: "var",
		required: false,
		category: "runtime",
		workers: ["PiHarnessWorker"],
		description: "Idle shutdown duration for hosted sandbox containers.",
	},
	{
		name: "CHECKFU_PRICE_REFRESH",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["ApiWorker"],
		description:
			"Set to openrouter to refresh model prices daily from OpenRouter's published list into the artifact bucket (default off).",
	},
	{
		name: "CHECKFU_DEPLOY_SOURCE_REVISION",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["ApiWorker"],
		description: "Git revision stamped on deploy and reported by ApiWorker health metadata.",
	},
	{
		name: "CHECKFU_DEPLOY_ENV_FILE",
		kind: "var",
		required: false,
		category: "deploy",
		workers: ["ApiWorker"],
		description:
			"The stage env file a deploy was told to use; the plan reads provider keys from it alone, never from the deploying shell.",
	},
	{
		name: "CHECKFU_PROVIDERS",
		kind: "var",
		required: false,
		category: "provider",
		workers: ["PiHarnessWorker"],
		description: "Custom provider manifest JSON.",
	},
	{
		name: "CHECKFU_PROVIDER_CATALOG",
		kind: "var",
		required: false,
		category: "provider",
		workers: ["ApiWorker"],
		description: "Stripped validation-only custom provider catalog derived from CHECKFU_PROVIDERS.",
	},
	{
		name: "CHECKFU_CONFIGURED_PROVIDERS",
		kind: "var",
		required: false,
		category: "provider",
		workers: ["ApiWorker"],
		description: "JSON list of configured provider IDs computed at deploy time for ApiWorker.",
	},
	{
		name: "CLOUDFLARE_ACCOUNT_ID",
		kind: "var",
		required: false,
		category: "provider",
		workers: ["PiHarnessWorker"],
		description: "Cloudflare account ID for HTTPS Cloudflare AI Gateway and Workers AI calls.",
	},
	{
		name: "CLOUDFLARE_GATEWAY_ID",
		kind: "var",
		required: false,
		category: "provider",
		workers: ["PiHarnessWorker"],
		description: "Cloudflare AI Gateway ID for gateway model and decision calls.",
	},
	{
		name: "CHECKFU_INBOUND_REGISTRATION_ORIGIN",
		kind: "var",
		required: false,
		category: "runtime",
		workers: ["ApiWorker"],
		description: "Public HTTPS origin used when registering inbound webhook subscriptions.",
	},
	{
		name: "CHECKFU_WEBHOOK_EGRESS_URL",
		kind: "var",
		required: false,
		category: "runtime",
		workers: ["ApiWorker"],
		description: "Optional outbound webhook egress proxy URL.",
	},
	{
		name: "CHECKFU_WEBHOOK_LOCAL_RUNTIME",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["ApiWorker", "PiHarnessWorker"],
		description: "Local dev signal enabling loopback HTTP destinations in non-production stages.",
	},
	{
		name: "CHECKFU_LOCAL_DEV",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["PiHarnessWorker"],
		description: "Local dev signal enabling loopback provider and GitHub base URL overrides.",
	},
	{
		name: "CHECKFU_OPENAI_BASE_URL",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["PiHarnessWorker"],
		description: "Local-dev loopback base URL override for OpenAI requests.",
	},
	{
		name: "CHECKFU_ANTHROPIC_BASE_URL",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["PiHarnessWorker"],
		description: "Local-dev loopback base URL override for Anthropic requests.",
	},
	{
		name: "CHECKFU_OPENROUTER_BASE_URL",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["PiHarnessWorker"],
		description: "Local-dev loopback base URL override for OpenRouter requests.",
	},
	{
		name: "CHECKFU_CLOUDFLARE_AI_GATEWAY_BASE_URL",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["PiHarnessWorker"],
		description: "Local-dev loopback base URL override for Cloudflare AI Gateway requests.",
	},
	{
		name: "CHECKFU_CLOUDFLARE_WORKERS_AI_BASE_URL",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["PiHarnessWorker"],
		description: "Local-dev loopback base URL override for Cloudflare Workers AI requests.",
	},
	{
		name: "CHECKFU_GITHUB_BASE_URL",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["PiHarnessWorker"],
		description: "Local-dev loopback base URL override for GitHub repository clones.",
	},
	{
		name: "CHECKFU_GITHUB_API_BASE_URL",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["PiHarnessWorker"],
		description: "Local-dev loopback base URL override for GitHub API calls.",
	},
	{
		name: "CHECKFU_TURN_TELEMETRY_URL",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["ApiWorker", "PiHarnessWorker", "TenantWorker"],
		description: "Non-production loopback URL for SQLite row and RPC budget telemetry collection.",
	},
	{
		name: "CHECKFU_LIFECYCLE_KILL_URL",
		kind: "var",
		required: false,
		category: "local_dev",
		workers: ["ApiWorker"],
		description:
			"Non-production loopback URL a lifecycle crash test uses to kill at named boundaries.",
	},

	// --- Platform Bindings ---
	{
		name: "ArtifactBucket",
		kind: "binding",
		required: true,
		category: "storage",
		workers: ["ApiWorker", "RepoWorker", "PiHarnessWorker"],
		description:
			"R2 bucket storing repo blobs, dependency caches, files, artifacts, and spillovers.",
	},
	{
		name: "Metrics",
		kind: "binding",
		required: true,
		category: "platform",
		workers: ["ApiWorker"],
		description: "Cloudflare Analytics Engine dataset recording operational counters.",
	},
	{
		name: "AI",
		kind: "binding",
		required: false,
		category: "provider",
		workers: ["PiHarnessWorker"],
		description: "Optional native Cloudflare Workers AI binding for AI Gateway without an API key.",
	},
	{
		name: "API",
		kind: "binding",
		required: true,
		category: "service",
		workers: ["McpWorker"],
		description: "Service binding from McpWorker to ApiWorker.",
	},
	{
		name: "ApiWorker",
		kind: "binding",
		required: true,
		category: "service",
		workers: ["PiHarnessWorker"],
		description: "Service binding from PiHarnessWorker to ApiWorker.",
	},
	{
		name: "PiHarnessWorker",
		kind: "binding",
		required: true,
		category: "service",
		workers: ["ApiWorker"],
		description:
			"Service binding from ApiWorker to SessionHostWorker (logical ID PiHarnessWorker).",
	},
	{
		name: "TenantDO",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["TenantWorker", "ApiWorker"],
		description:
			"SQLite Durable Object owning tenant metadata, agents, environments, keys, and budgets.",
	},
	{
		name: "SessionDO",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description: "SQLite Durable Object owning live session state, event log, and step journal.",
	},
	{
		name: "RepoLineageDO",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["RepoWorker", "ApiWorker", "PiHarnessWorker"],
		description:
			"SQLite Durable Object owning SHA-256 blobs, trees, commits, and refs per lineage.",
	},
	{
		name: "PiSession",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["PiHarnessWorker"],
		description: "Pi Durable runtime Durable Object executing agent turns.",
	},
	{
		name: "SessionWorkspace",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["PiHarnessWorker"],
		description: "Durable Object coordinating sandbox lifecycle, tools, and storage egress proxy.",
	},
	{
		name: "SessionSandbox",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["PiHarnessWorker"],
		description: "Container-backed Durable Object hosting isolated agent sandboxes.",
	},
	{
		name: "CodemodeSandbox",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["CodemodeSandboxWorker", "PiHarnessWorker", "ApiWorker"],
		description: "Durable Object executing sandboxed Code Mode scripts.",
	},
	{
		name: "Connection",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["PiHarnessWorker"],
		description: "Durable Object managing vault credentials, OAuth flows, and MCP connections.",
	},
	{
		name: "EnvironmentWork",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["PiHarnessWorker"],
		description: "Durable Object leasing work items to self-hosted environment runners.",
	},
	{
		name: "AutomationDO",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description:
			"SQLite Durable Object owning cross-run automation schedules, cursors, and admission.",
	},
	{
		name: "AutomationRunDO",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description: "SQLite Durable Object owning per-run automation journals, waits, and signals.",
	},
	{
		name: "ArtifactObjects",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description: "Durable Object coordinating artifact manifests and R2 uploads.",
	},
	{
		name: "FileObjects",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description: "Durable Object coordinating uploaded file metadata and R2 objects.",
	},
	{
		name: "WorkflowOutputObjects",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description: "Durable Object coordinating persisted workflow run outputs in R2.",
	},
	{
		name: "InboundChannels",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description: "Durable Object coordinating inbound channel bindings and event routing.",
	},
	{
		name: "InboundIntegrations",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description: "Durable Object coordinating inbound webhook integration bindings.",
	},
	{
		name: "WebhookDeliverer",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description: "Durable Object executing signed outbound webhook deliveries with retry backoff.",
	},
	{
		name: "WebhookFanout",
		kind: "binding",
		required: true,
		category: "durable_object",
		workers: ["ApiWorker"],
		description:
			"Durable Object fanning out published events across workspace webhook endpoints and carrying a stop of a workspace's running work or the purge of a deleted workspace to its end.",
	},
] as const

export const WORKER_CONFIG_BY_NAME: ReadonlyMap<string, WorkerConfigEntry> = new Map(
	WORKER_CONFIG_MANIFEST.map((entry) => [entry.name, entry]),
)

export const REQUIRED_DEPLOY_SECRETS: ReadonlyArray<WorkerConfigEntry> =
	WORKER_CONFIG_MANIFEST.filter(
		(entry) => entry.kind === "secret" && entry.required && entry.category !== "platform",
	)

export const PROVIDER_CONFIG_ENTRIES: ReadonlyArray<WorkerConfigEntry> =
	WORKER_CONFIG_MANIFEST.filter(
		(entry) => entry.category === "provider" && (entry.kind === "secret" || entry.kind === "var"),
	)

export const DEPLOY_CONFIG_REQUIREMENTS = {
	required_secrets: REQUIRED_DEPLOY_SECRETS.map((entry) => entry.name),
	provider_secrets: PROVIDER_CONFIG_ENTRIES.flatMap((entry) =>
		entry.kind === "secret" ? [entry.name] : [],
	),
	provider_vars: PROVIDER_CONFIG_ENTRIES.flatMap((entry) =>
		entry.kind === "var" ? [entry.name] : [],
	),
} as const
