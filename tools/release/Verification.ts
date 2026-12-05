import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import * as Schema from "effect/Schema"
import type { comparePackedContract } from "./Contract.ts"

export const surfaces = ["api", "mcp", "sdk", "yaml", "ui", "cli"] as const
type Surface = (typeof surfaces)[number]
const groupRunners = {
	clients: { cwd: "tools/release", script: "test" },
	ui: { cwd: "apps/app", script: "test" },
	browser: { cwd: "apps/app", script: "test" },
	mcp: { cwd: "apps/mcp", script: "test" },
	api: { cwd: "apps/api", script: "test" },
	project: { cwd: "apps/api", script: "test:workerd" },
	machines: { cwd: "apps/api", script: "test:workerd" },
	harnesses: { cwd: "apps/api", script: "test:workerd" },
	"harness-automations": { cwd: "apps/api", script: "test:workerd" },
	"harness-connections": { cwd: "apps/api", script: "test:workerd" },
	"provider-turns": { cwd: "apps/api", script: "test:workerd" },
	"coding-sdk-mcp": { cwd: "apps/api", script: "test:workerd" },
	"coding-cli-yaml": { cwd: "apps/api", script: "test:workerd" },
	"workflow-workerd": { cwd: "apps/api", script: "test:workerd" },
	domain: { cwd: "packages/domain", script: "test" },
} as const
export type Group = keyof typeof groupRunners

const suite = {
	clients: "tools/release/Package.test.ts",
	ui: "apps/app/test/user-journey.test.ts",
	uiSessionDiagnostics: "apps/app/test/session-diagnostics.test.ts",
	browserSessionToolIssues: "apps/app/test/browser-session-tool-issues.test.ts",
	browserSessionToolPause: "apps/app/test/browser-session-tool-pause.test.ts",
	browserSessionArchive: "apps/app/test/browser-session-archive.test.ts",
	browserEnvironmentCreate: "apps/app/test/browser-environment-create.test.ts",
	browserEnvironmentArchive: "apps/app/test/browser-environment-archive.test.ts",
	browserResourceNameSearch: "apps/app/test/browser-resource-name-search.test.ts",
	browserWorkspaceNamePicker: "apps/app/test/browser-workspace-name-picker.test.ts",
	browser: "apps/app/test/browser-agent-journey.test.ts",
	browserAgentProject: "apps/app/test/browser-agent-project.test.ts",
	browserAgentReauth: "apps/app/test/browser-agent-reauth.test.ts",
	browserAuth: "apps/app/test/browser-auth.test.ts",
	browserNavigation: "apps/app/test/browser-narrow-navigation.test.ts",
	browserTranscript: "apps/app/test/browser-transcript-search.test.ts",
	browserSessionNavigation: "apps/app/test/browser-session-navigation.test.ts",
	browserSessionInterruption: "apps/app/test/browser-session-interruption.test.ts",
	runtimeBrowser: "apps/app/test/browser-session-runtime.test.ts",
	automationBrowser: "apps/app/test/browser-automation-context.test.ts",
	automationInputNamesBrowser: "apps/app/test/browser-automation-inputs.test.ts",
	handoffBrowser: "apps/app/test/browser-harness-automation-handoff.test.ts",
	automationRunHistoryBrowser: "apps/app/test/browser-automation-run-history.test.ts",
	automationArchiveBrowser: "apps/app/test/browser-automation-archive.test.ts",
	automationRunFilesBrowser: "apps/app/test/browser-automation-run-files.test.ts",
	automationPreviewBrowser: "apps/app/test/browser-automation-preview.test.ts",
	automationExportBrowser: "apps/app/test/browser-automation-export.test.ts",
	automationWorkflowBrowser: "apps/app/test/browser-automation-workflow.test.ts",
	workflowApprovalsBrowser: "apps/app/test/browser-workflow-approvals.test.ts",
	workflowSaveRecoveryBrowser: "apps/app/test/browser-workflow-save-recovery.test.ts",
	automationWorkflowTools: "apps/api/test/workerd/WorkflowTools.workerd.ts",
	automationWorkflows: "apps/api/test/workerd/AutomationWorkflows.workerd.ts",
	automationWorkflowRestarts: "apps/api/test/workerd/AutomationWorkflowRestarts.workerd.ts",
	workerRetirement: "apps/api/test/workerd/WorkerRetirement.workerd.ts",
	automationEditRetryBrowser: "apps/app/test/browser-automation-edit-retry.test.ts",
	codingBrowser: "apps/app/test/browser-coding-journey.test.ts",
	browserFiles: "apps/app/test/browser-file-upload.test.ts",
	browserArtifactFiles: "apps/app/test/browser-artifact-files.test.ts",
	browserInbound: "apps/app/test/browser-inbound-delivery.test.ts",
	browserOutboundWebhook: "apps/app/test/browser-outbound-webhook.test.ts",
	browserLinearAutomation: "apps/app/test/browser-linear-automation.test.ts",
	browserIntegrationCatalog: "apps/app/test/browser-integration-catalog.test.ts",
	browserMemory: "apps/app/test/browser-memory-journey.test.ts",
	browserAdmission: "apps/app/test/browser-session-admission.test.ts",
	browserRepositorySetup: "apps/app/test/browser-repository-setup.test.ts",
	browserCredentials: "apps/app/test/browser-provider-credential.test.ts",
	browserVaultDetail: "apps/app/test/browser-vault-detail.test.ts",
	browserCustomUsage: "apps/app/test/browser-custom-harness-usage.test.ts",
	browserRoutedModel: "apps/app/test/browser-routed-model.test.ts",
	browserStaticMcp: "apps/app/test/browser-static-mcp-revocation.test.ts",
	browserAgentMcpPreview: "apps/app/test/browser-agent-mcp-preview.test.ts",
	browserConnectionPreviewReauth: "apps/app/test/browser-connection-preview-reauth.test.ts",
	browserAgentConnectionHandoff: "apps/app/test/browser-agent-connection-handoff.test.ts",
	browserAgentOpenApi: "apps/app/test/browser-agent-openapi.test.ts",
	browserMcpConnectorPresets: "apps/app/test/browser-mcp-connector-presets.test.ts",
	mcp: "apps/mcp/test/Mcp.interoperability.test.ts",
	api: "apps/api/test/Api.mounted-admission.test.ts",
	webhooksApi: "apps/api/test/Api.webhooks.test.ts",
	sessionsApi: "apps/api/test/Api.sessions.test.ts",
	mountedAdmission: "apps/api/test/workerd/SessionAdmission.workerd.ts",
	outputs: "apps/api/test/Api.outputs.test.ts",
	outputUi: "apps/app/test/session-files.test.ts",
	outputBrowser: "apps/app/test/browser-output-history.test.ts",
	automationApi: "apps/api/test/Api.automations.test.ts",
	project: "apps/api/test/workerd/PiSession.workerd.ts",
	machines: "apps/api/test/workerd/PiSessionMachines.workerd.ts",
	piReceiptRecovery: "apps/api/test/workerd/PiModelReceiptRecovery.workerd.ts",
	harnesses: "apps/api/test/workerd/Harnesses.workerd.ts",
	harnessAutomations: "apps/api/test/workerd/HarnessAutomations.workerd.ts",
	scheduleArming: "apps/api/test/workerd/ScheduleArming.workerd.ts",
	harnessOpenApi: "apps/api/test/workerd/HarnessOpenApi.workerd.ts",
	providerCredentials: "apps/api/test/workerd/ProviderCredentials.workerd.ts",
	workflowJudgment: "apps/api/test/workerd/WorkflowJudgment.workerd.ts",
	providerCredentialDispatch: "apps/api/test/ProviderCredentials.test.ts",
	inboundIntegrations: "apps/api/test/workerd/InboundIntegrations.workerd.ts",
	turnExecutors: "apps/api/test/workerd/TurnExecutor.workerd.ts",
	codingClients: "apps/api/test/workerd/CodingClients.workerd.ts",
	toolPauseClients: "apps/api/test/workerd/ToolPauseClients.workerd.ts",
	toolRecoveryClients: "apps/api/test/workerd/ToolRecoveryClients.workerd.ts",
	toolResultClients: "apps/api/test/workerd/ToolResultClients.workerd.ts",
	files: "packages/domain/test/Files.verify.test.ts",
	mounts: "packages/domain/test/MountedSession.verify.test.ts",
	mountDecision: "packages/domain/test/MountedSession.test.ts",
	usage: "apps/api/test/Api.model-usage.test.ts",
	providerUsage: "apps/api/test/PiModelUsage.test.ts",
	usageUi: "apps/app/test/session-usage.test.ts",
	usageProof: "packages/domain/test/ModelUsage.verify.test.ts",
	oauthStorage: "apps/api/test/OAuthGrantStore.test.ts",
	oauthRecovery: "apps/api/test/OAuthCustody.qualification.test.ts",
	oauthNative: "apps/api/test/workerd/OAuthCustody.workerd.ts",
	privateRoles: "apps/api/test/workerd/ApiRoles.workerd.ts",
	memoryStat: "apps/api/test/workerd/MemoryStat.workerd.ts",
	oauthDispatch: "apps/api/test/OAuthCredentials.test.ts",
	oauthProof: "packages/domain/test/OAuthGrant.verify.test.ts",
	oauthAuthorization: "apps/api/test/OAuthAuthorization.test.ts",
	oauthClaims: "apps/api/test/OAuthAuthorizations.test.ts",
	oauthOwner: "apps/api/test/OAuthOwner.test.ts",
	oauthDashboard: "apps/app/test/oauth.test.ts",
	oauthForm: "apps/app/test/mcp-connection.test.ts",
	oauthBrowser: "apps/app/test/browser-oauth-connection.test.ts",
	oauthVault: "apps/app/test/vaults.test.ts",
} as const

interface SurfaceCell {
	readonly status: "passed" | "failed" | "unverified" | "not applicable"
	readonly cases?: ReadonlyArray<string>
	readonly reason?: string
}

interface Feature {
	readonly promise: string
	readonly notApplicable?: Partial<Record<Surface, string>>
}

const features = {
	"automation-workflow": {
		promise: "Preview and save a workflow, then use its routing, action results and run history",
	},
	"outbound-webhook-destination": {
		promise:
			"Change a webhook destination while keeping its endpoint, subscriptions and signing secret",
	},
	"inbound-integrations": {
		promise:
			"Configure signed incoming endpoints, rotate a provider secret, and start each accepted delivery once",
		notApplicable: {
			mcp: "Management MCP can list endpoints. Configuration and secret rotation use a write surface.",
			yaml: "Project YAML has no incoming endpoint resource",
		},
	},
	"external-mcp-tools": {
		promise:
			"Discover and call external MCP tools from scripts and directly without exposing credentials",
	},
	"static-mcp-revocation": {
		promise:
			"Use an MCP tool with a static credential, then stop requests from the same Session after its credential or vault is revoked",
	},
	"automation-scheduled-context": {
		promise:
			"Fire a real schedule, read unchanged uploaded bytes, write mounted memory and call MCP with the selected credential",
	},
	"automation-context-reuse": {
		promise:
			"Rerun an Automation with a new MCP credential, reuse its memory and uploaded bytes, and preserve the earlier Session and its credential pin",
	},
	"harness-automation-handoff": {
		promise:
			"Run a handoff Automation with its Agent instructions and mounts, preserve a read-only Artifact, save Memory, enforce tool policy, and read the exact Session File and Artifact",
	},
	"coding-task": {
		promise: "Fix an attached coding project, follow up and independently run both saved versions",
	},
	"agent-create-recovery": {
		promise:
			"Recover an Agent create whose reply was lost without duplicating it or changing its original intent",
	},
	"session-runtime-context": {
		promise:
			"Select a Session runtime while retaining the original Agent version, Environment, transcript and file bytes",
	},
	"provider-model-binding": {
		promise:
			"Use the Agent's selected model credential, then refuse further turns after revocation without making another provider request or changing recorded usage",
	},
	"session-spend-limit": {
		promise:
			"With a Session model spend limit set, stop new requests when recorded cost reaches the limit or a settled request has unknown cost. Resume with fresh input after raising a reached limit or clearing the limit.",
	},
	"deepseek-openrouter": {
		promise:
			"Choose the routed model, use it for consecutive turns with retained conversation and read the reported charges",
	},
	"live-reply": {
		promise:
			"Observe tentative text before a reply finishes, then retain only the one committed message",
		notApplicable: {
			mcp: "MCP lists saved Session events and has no tool for a live reply subscription",
			yaml: "Project and request YAML can start a turn; live replies are a stream with no request body",
		},
	},
	"tool-pause-live-reply": {
		promise: "Clear tentative text at a tool pause and retain one committed reply after answering",
		notApplicable: {
			mcp: "MCP can submit the result and list saved events. It has no live reply subscription.",
			yaml: "Request YAML can supply a tool result. Live reply observation requires a stream.",
		},
	},
	"tool-result": {
		promise: "Answer a paused Session tool call and keep one accepted result and final reply",
	},
	"session-title-search": {
		promise: "Find saved Sessions by title across pages while keeping other filters",
		notApplicable: {
			yaml: "Project YAML defines resources; saved Session searches are read requests.",
		},
	},
	"file-mount": {
		promise: "Read uploaded files in an agent and retain their bytes after a refused write",
	},
	"saved-file-search": {
		promise: "Find an existing File by a literal filename fragment across pages",
		notApplicable: {
			yaml: "Project YAML references a File by ID. Filename discovery is a read request.",
		},
	},
	"session-interruption": {
		promise:
			"Interrupt a running turn, discard its provisional reply, and keep using the same Session with its published history",
	},
	"artifact-mount": {
		promise: "Read a pinned artifact as files and refuse writes",
	},
	"skill-mount": {
		promise: "Tell the agent about a mounted skill and read it with file tools",
	},
	"skill-inspection": {
		promise: "Find out why a Skill version cannot mount and use a valid pinned version",
	},
	"output-history": {
		promise:
			"Page through saved captures, read the original bytes, and omit deleted files without losing the remaining captures",
		notApplicable: {
			yaml: "Project YAML defines inputs and schedules; clients read persisted captures",
		},
	},
} as const satisfies Record<string, Feature>

interface Journey {
	readonly id: string
	readonly feature?: keyof typeof features
	readonly group: Group
	readonly file: (typeof suite)[keyof typeof suite]
	readonly promise: string
	readonly surfaces: ReadonlyArray<Surface>
	readonly boundary: string
	readonly notApplicable?: string
	/** The fewest distinct cases the journey must report. Additional cases may supplement required clauses. */
	readonly expectedCases?: number
	/** Named behaviors with one passing assertion each. Without a case minimum, this is the exact case list. */
	readonly requiredClauses?: ReadonlyArray<string>
	readonly usesPackageCandidates?: true
}

const harnessContractClauses = [
	"finish",
	"recover",
	"replay",
	"conversation-history",
	"interrupt",
	"tool-continuation",
	"tool-conversation-scope",
] as const

// Only surfaces that perform the promised action belong here. Reading another
// client's result does not qualify that surface as a second implementation.
export const journeys: ReadonlyArray<Journey> = [
	{
		id: "browser-narrow-navigation",
		group: "browser",
		file: suite.browserNavigation,
		promise: "Open every dashboard section from the narrow navigation without scrolling sideways",
		surfaces: ["ui"],
		boundary:
			"Chrome authenticates at narrow width and opens the compact menu with the keyboard. Escape returns focus to the menu, and activating Agents moves focus into the page so Tab reaches New agent. Every link fits, opens the right page with a matching title and active section, and closes the menu. Widening verifies the desktop sidebar. An Automation draft and Webhooks have distinct titles in separate tabs.",
		notApplicable: "The dashboard navigation is a browser control.",
	},
	{
		id: "browser-archived-catalogs",
		group: "browser",
		file: suite.browserNavigation,
		promise: "Find archived Agents, Environments, Automations, and Memory stores in the dashboard",
		surfaces: ["ui"],
		boundary:
			"The SDK creates and archives named resources. At phone width Chrome opens each archived row with its status alongside the name and every cell in view without sideways scrolling. Back restores the filtered catalog. The Agent catalog keeps its desktop table, carries the filter to its next page, and resets the cursor when the filter turns off.",
		notApplicable: "This verifies discoverability in dashboard catalogs.",
	},
	{
		id: "browser-page-recovery",
		group: "browser",
		file: suite.browserNavigation,
		promise: "Recover the signed-in page after an interrupted route load",
		surfaces: ["ui"],
		boundary:
			"Chrome blocks a route script during signed-in navigation. The recovery control reloads the same Vaults URL into a fresh document and shows a Vault independently created through the API without signing in again.",
		notApplicable: "Reloading the dashboard is a browser action.",
	},
	{
		id: "browser-integration-catalog",
		group: "browser",
		file: suite.browserIntegrationCatalog,
		expectedCases: 1,
		promise:
			"Open the integration catalog from the dashboard navigation and open supported provider, MCP, webhook, and channel setup with the integration selected",
		surfaces: ["ui"],
		boundary:
			"At phone width, Chrome finds setup actions above catalog reference entries and sees the first action without scrolling. A reference-only result can be restored while its category and search stay active. Chrome follows supported setup links through the production dashboard with controlled API replies.",
		notApplicable: "The dashboard catalog opens preselected setup forms",
	},
	{
		id: "browser-incoming-recovery",
		group: "browser",
		file: suite.browserIntegrationCatalog,
		expectedCases: 1,
		promise:
			"Recover an uncertain incoming endpoint create with deliberate replacement and revocation",
		surfaces: ["ui"],
		boundary:
			"Chrome and production Dashboard authentication with counted API replies and inventory",
		notApplicable:
			"The recovery prompt, inventory refresh, and replacement decision are Dashboard controls",
	},
	{
		id: "browser-outbound-webhook-setup",
		group: "browser",
		file: suite.browserOutboundWebhook,
		promise:
			"Reject an invalid destination, recover the same webhook and signing secret after a lost create reply, and keep the secret out of the detail page",
		surfaces: ["ui"],
		boundary:
			"Chrome and production Dashboard and HTTP/domain handlers. Independent API reads check endpoint identity and subscriptions, and the receiver counts deliveries.",
		notApplicable: "This journey exercises the dashboard's setup form and one-time secret display",
	},
	{
		id: "browser-outbound-webhook-destination",
		feature: "outbound-webhook-destination",
		group: "browser",
		file: suite.browserOutboundWebhook,
		promise:
			"Move an existing webhook to a corrected receiver after a redirect and an unconfirmed save, preserving subscriptions, signing, and delivery history",
		surfaces: ["ui"],
		boundary:
			"Chrome, production HTTP and domain handlers, a concurrent independent SDK update, and exact captured receiver requests with signature verification.",
	},
	{
		id: "browser-outbound-webhook-secret-rotation",
		group: "browser",
		file: suite.browserOutboundWebhook,
		promise:
			"Recover the signing secret after a lost rotation reply, a throttled retry, and renewed sign-in, then verify the next delivery with both secrets",
		surfaces: ["ui"],
		boundary:
			"Chrome, two-tab Dashboard sign-in, production HTTP and domain handlers, an independent endpoint read, and signature checks on the observed receiver request. Reload keeps the expiry visible without revealing the secret.",
		notApplicable:
			"This journey exercises the dashboard confirmation and one-time signing secret receipt",
	},
	{
		id: "browser-outbound-webhook-delivery-controls",
		group: "browser",
		file: suite.browserOutboundWebhook,
		promise:
			"Recover a redirect-disabled webhook after a lost resume reply, send one new delivery, and pause while retaining its history",
		surfaces: ["ui"],
		boundary:
			"Chrome and production Dashboard and HTTP/domain handlers, with an instrumented receiver and independent API reads of endpoint state and delivery history.",
		notApplicable: "This journey exercises dashboard delivery controls",
	},
	{
		id: "browser-outbound-webhook",
		group: "browser",
		file: suite.browserOutboundWebhook,
		promise:
			"Send a test webhook, recover the delivered receipt after a lost reply, and diagnose a destination redirect",
		surfaces: ["ui"],
		boundary:
			"Chrome, production Dashboard and HTTP/domain handlers, a controlled receiver, and independent delivery reads",
		notApplicable: "This journey operates the Dashboard test and delivery history controls",
	},
	{
		id: "webhook-destination-api",
		feature: "outbound-webhook-destination",
		group: "api",
		file: suite.webhooksApi,
		promise:
			"Update a redirect-disabled endpoint and redeliver its original event to the corrected destination",
		surfaces: ["api"],
		boundary:
			"HTTP and production domain handlers with an instrumented receiver and durable delivery records",
	},
	{
		id: "webhook-destination-clients",
		feature: "outbound-webhook-destination",
		group: "clients",
		file: suite.clients,
		usesPackageCandidates: true,
		promise:
			"Reject an insecure receiver and save a corrected webhook URL using the installed clients",
		surfaces: ["cli", "sdk", "yaml"],
		boundary:
			"Installed candidate packages, CLI flags and YAML request input, production HTTP and independent persisted endpoint reads",
	},
	{
		id: "webhook-destination-mcp",
		feature: "outbound-webhook-destination",
		group: "mcp",
		file: suite.mcp,
		promise:
			"Discover the update tool over MCP and move a paused webhook without changing its subscriptions or secret",
		surfaces: ["mcp"],
		boundary:
			"Independent MCP client over the public protocol, production HTTP/domain, and independent SDK readback",
	},
	{
		id: "inbound-integrations",
		feature: "inbound-integrations",
		group: "project",
		file: suite.inboundIntegrations,
		usesPackageCandidates: true,
		promise:
			"Verify signed webhook and Discord deliveries, rotate credentials through installed clients, run each delivery once, and reply to the originating Discord interaction",
		surfaces: ["api", "cli", "sdk"],
		boundary:
			"Installed CLI and SDK with production HTTP through Workerd and native storage and alarms, GitHub delivery through Emulate, and scripted model and Discord HTTP endpoints",
	},
	{
		id: "connected-channel-reply",
		group: "project",
		file: suite.inboundIntegrations,
		promise:
			"A signed channel interaction reads emulated service data through a saved connection, starts one run on duplicate delivery, and replies to the original interaction",
		surfaces: ["api"],
		boundary:
			"Native API, credential custody and harness Workers, a fixture MCP server reading an issue from Emulate, and a signed Discord interaction and HTTP reply receiver",
		notApplicable: "The signed interaction and authenticated checks use the HTTP API",
	},
	{
		id: "inbound-endpoint-list-mcp",
		group: "project",
		file: suite.inboundIntegrations,
		promise: "Discover and list saved endpoints through management MCP after credential changes",
		surfaces: ["mcp"],
		boundary:
			"An independent MCP protocol client calls the production Worker against native API state and compares the full list with an authenticated HTTP read",
		notApplicable: "This journey checks the management MCP tool catalog and transport",
	},
	{
		id: "browser-linear-automation",
		group: "browser",
		file: suite.browserLinearAutomation,
		promise:
			"Save a model key and MCP credential in Chrome, configure a Linear automation, and read the exact issue after OAuth expiry and duplicate delivery",
		surfaces: ["ui", "api"],
		boundary:
			"Chrome and native API, Connection and harness Workers use a stateful Linear emulator with signed delivery and an independent issue read. The Run shows the Automation task from the admitted Session, while an independent transcript read confirms the incoming event was a separate message.",
		notApplicable:
			"This journey uses dashboard controls for credential setup and transcript navigation",
	},
	{
		id: "browser-inbound-delivery",
		group: "browser",
		file: suite.browserInbound,
		promise:
			"Create an on-demand automation and signed endpoint in the dashboard, keep the saved URL after reload, open its run and reply, then revoke it and refuse a fresh delivery",
		surfaces: ["ui"],
		boundary:
			"Chrome and the production dashboard connected to Workerd, one-time signing secret entered into an independent synthetic sender, and native automation history with a simulated model",
		notApplicable: "This case exercises the dashboard configuration and navigation controls",
	},
	{
		id: "browser-inbound-native-credentials",
		feature: "inbound-integrations",
		group: "browser",
		file: suite.browserInbound,
		promise:
			"Install and replace a Linear signing secret and prove every accepted delivery runs once",
		surfaces: ["ui"],
		boundary:
			"Chrome and the production dashboard create and manage the endpoint. An independent sender verifies old, fresh, duplicate and revoked signatures against Workerd and counts provider requests.",
	},
	{
		id: "browser-workflow-native-account-events",
		feature: "automation-workflow",
		group: "browser",
		file: suite.browserInbound,
		promise: "Configure a native payment webhook and run its selected workflow once",
		surfaces: ["ui"],
		boundary:
			"Chrome configures the event and signing secret. Workerd processes the signed Stripe fixture twice, and an independent HTTP read checks the single resulting workflow run.",
	},
	{
		id: "coding-task-ui",
		feature: "coding-task",
		group: "browser",
		file: suite.codingBrowser,
		promise:
			"Fix a mounted coding project in Chrome, follow up and independently execute both downloaded versions, and see live reply text reconcile to one saved message",
		surfaces: ["ui"],
		boundary:
			"Chrome and production dashboard build connected to native Workers and Linux machine; real upload, message, history, download and archive controls; independent event reads and a scripted provider that holds the final text",
	},
	{
		id: "coding-task-sdk",
		usesPackageCandidates: true,
		feature: "coding-task",
		group: "coding-sdk-mcp",
		file: suite.codingClients,
		promise:
			"Fix a mounted coding project, follow up and independently execute both saved versions through sdk",
		surfaces: ["sdk"],
		boundary:
			"installed candidate npm packages outside the checkout, native Workers, Durable Objects, R2 and Linux machine; scripted provider HTTP, independent source and output execution",
	},
	{
		id: "coding-task-cli",
		usesPackageCandidates: true,
		feature: "coding-task",
		group: "coding-cli-yaml",
		file: suite.codingClients,
		promise:
			"Fix a mounted coding project, follow up and independently execute both saved versions through cli",
		surfaces: ["cli"],
		boundary:
			"installed candidate npm packages outside the checkout, native Workers, Durable Objects, R2 and Linux machine; scripted provider HTTP, independent source and output execution",
	},
	{
		id: "coding-task-yaml",
		usesPackageCandidates: true,
		feature: "coding-task",
		group: "coding-cli-yaml",
		file: suite.codingClients,
		promise:
			"Fix a mounted coding project, follow up and independently execute both saved versions through yaml",
		surfaces: ["yaml"],
		boundary:
			"YAML-authored session and event requests through the installed CLI; native Workers and machine, independent source and downloaded output checks",
	},
	{
		id: "coding-task-mcp",
		usesPackageCandidates: true,
		feature: "coding-task",
		group: "coding-sdk-mcp",
		file: suite.codingClients,
		promise:
			"Fix a mounted coding project, follow up and independently execute both saved versions through mcp",
		surfaces: ["mcp"],
		boundary:
			"independent MCP client and real MCP Worker for session creation, follow-ups, output/history reads and cleanup; binary input/output bytes use HTTP, which MCP does not expose; native machine and scripted provider",
	},
	{
		id: "oauth-grant-storage",
		expectedCases: 10,
		group: "api",
		file: suite.oauthStorage,
		promise:
			"Reject stale token replies across reauthorization, replacement, erasure and transaction failure",
		surfaces: [],
		boundary:
			"production custody and grant writers against real SQLite, with controlled transaction failures and reordered replies",
		notApplicable:
			"Private storage verification does not establish an owner authorization flow or a public client surface.",
	},
	{
		id: "oauth-native-recovery",
		group: "project",
		file: suite.oauthNative,
		promise:
			"Recover a Worker killed during refresh without replaying a rotating token or losing an unrelated committed grant",
		surfaces: [],
		boundary:
			"Production custody and refresh resolver in native Workers with persisted SQLite across SIGKILL and restart; external authorization server response is substituted",
		expectedCases: 1,
	},
	{
		id: "private-rpc-roles",
		group: "project",
		file: suite.privateRoles,
		expectedCases: 1,
		promise:
			"Enforce each private API method's assigned Worker role, including app-only MCP authorization, and reject unprivileged callers",
		surfaces: [],
		boundary:
			"native production API Worker and real service bindings from app, harness, content and an unprivileged Worker; unauthenticated HTTP is also refused",
	},
	{
		id: "mounted-memory-stat",
		group: "project",
		file: suite.memoryStat,
		expectedCases: 1,
		promise: "Return bounded file metadata for mounted Memory at small and maximum content sizes",
		surfaces: [],
		boundary:
			"Production Harness-to-API RPC through Workerd bindings with persisted Memory and Session owners",
	},
	{
		id: "oauth-custody-recovery",
		group: "api",
		file: suite.oauthRecovery,
		promise:
			"Keep an expired grant after a transient failure before dispatch, and refuse uncertain refresh replays, erased access and stale replies",
		surfaces: [],
		boundary:
			"Production private stores and credential resolver against actual SQLite with controlled authority and token server responses",
		expectedCases: 12,
	},
	{
		id: "oauth-request-dispatch",
		expectedCases: 36,
		requiredClauses: [
			"shared-refresh",
			"concurrent-tool-refresh",
			"late-revocation",
			"tool-call-no-replay",
		],
		group: "api",
		file: suite.oauthDispatch,
		promise:
			"Share one rotating refresh across concurrent tool calls, discard late tokens after revocation and never replay an ambiguous tool call",
		surfaces: [],
		boundary:
			"production grant resolver, actual MCP client and local HTTP server; pinned OAuth SDK with a controlled authorization-server HTTP boundary",
		notApplicable:
			"This verifies internal dispatch and literal/hostname URL validation; owner browser authorization and connection-time DNS egress policy remain separate.",
	},
	{
		id: "oauth-approval-generation",
		group: "api",
		file: suite.oauthDispatch,
		promise:
			"Keep a reviewed OAuth authorization through token refresh and refuse it after explicit reconnect",
		surfaces: [],
		boundary:
			"Production credential resolver, private SQLite grants, local MCP transport, and independently observed OpenAPI dispatch. An expired grant refreshes under its original authorization. Explicit reconnection blocks earlier approvals before any request.",
	},
	{
		id: "oauth-lifecycle-proof",
		group: "domain",
		file: suite.oauthProof,
		promise:
			"Prove monotonic grant epochs, terminal erasure and refusal of stale code and refresh replies",
		surfaces: [],
		boundary:
			"Alchemy/Z3 against the exact lifecycle functions used by the private SQL writer, with bounded sequence exploration and real-code agreement",
		notApplicable:
			"The proof covers lifecycle transitions; SQL atomicity, token erasure, HTTP and browser cookies require execution checks.",
	},
	{
		id: "oauth-authorization-protocol",
		expectedCases: 17,
		group: "api",
		file: suite.oauthAuthorization,
		promise:
			"Discover and pin an OAuth issuer and resource, require PKCE and validate the callback issuer before redeeming a code",
		surfaces: [],
		boundary:
			"production discovery and code exchange through the pinned OAuth SDK with a controlled authorization-server HTTP boundary",
		notApplicable:
			"Protocol execution does not establish owner browser binding, callback cookies or the dashboard flow.",
	},
	{
		id: "oauth-owner-claims",
		expectedCases: 10,
		group: "api",
		file: suite.oauthClaims,
		promise:
			"Consume owner callback codes once across restart, expiry and credential replacement, and commit tokens with their success receipt",
		surfaces: [],
		boundary:
			"production authorization claim writers against file-backed SQLite and controlled transaction failures",
		notApplicable:
			"Private claim storage does not establish browser behavior or an installed client surface.",
	},
	{
		id: "oauth-owner-controller",
		expectedCases: 9,
		group: "api",
		file: suite.oauthOwner,
		promise:
			"Reserve pending credentials atomically, bind confirmation to the original browser and refuse late exchanges and confirmation retries after revocation",
		surfaces: [],
		boundary:
			"production owner controller, SDK protocol and SQLite custody with a PKCE-validating authorization server boundary",
		notApplicable:
			"The controller requires separate native Worker, domain-producer and browser qualification.",
	},
	{
		id: "browser-mcp-oauth",
		group: "browser",
		file: suite.oauthBrowser,
		promise:
			"Authorize and select an MCP credential in Chrome, start a tool-using session, refresh an expired token, reconnect a refused grant and refuse further requests after revocation",
		surfaces: ["ui", "api"],
		boundary:
			"Chrome across distinct HTTPS sites, built dashboard assets and production dashboard Worker with app-only API service binding, native API/harness/Connection Workers, durable SQLite and a real Linux workspace; external authorization server and model are protocol fixtures",
		notApplicable:
			"Chrome exercises authorization, credential selection, session startup and transcript inspection. Direct HTTP reads the saved bindings and drives follow-up turns.",
	},
	{
		id: "browser-oauth-revokes-credential",
		group: "browser",
		file: suite.oauthBrowser,
		usesPackageCandidates: true,
		promise:
			"Refuse credential use across active sessions after the dashboard archives the OAuth connection",
		surfaces: ["api", "ui", "sdk", "cli", "yaml", "mcp"],
		boundary:
			"Chrome archives the credential and sees the rejected follow-up. Installed clients and authenticated HTTP send follow-up tasks to existing sessions. Native Workers and sandbox with independent provider and tool call counts.",
	},
	{
		id: "oauth-client-bindings",
		group: "browser",
		file: suite.oauthBrowser,
		usesPackageCandidates: true,
		promise:
			"Bind a connected credential through installed SDK, CLI JSON/YAML requests and management MCP; execute real tools before and after token refresh, and refuse requests after revocation",
		surfaces: ["sdk", "cli", "yaml", "mcp"],
		boundary:
			"candidate archives installed outside the checkout, native API/management MCP/harness/Connection Workers and protocol authorization server; independent HTTP history observations; YAML covers CLI request bodies; project authoring and cron delivery have a separate journey",
		notApplicable:
			"This case exercises credential bindings through installed clients and management MCP",
	},
	{
		id: "oauth-authored-automation",
		group: "browser",
		file: suite.oauthBrowser,
		usesPackageCandidates: true,
		promise:
			"Preview and apply a YAML automation, preserve unchanged reapply, and execute its bound MCP tool from a real cron run after token expiry without signing in again",
		surfaces: ["yaml", "cli"],
		boundary:
			"real project YAML and installed CLI archive; native cron alarm delivery without a manual trigger or clock substitution; independent HTTP observations require the exact scheduled trigger, tool response, one sign-in and rotated grant",
		notApplicable: "Project authoring uses YAML and the installed CLI; cron delivery is internal",
	},
	{
		id: "oauth-dashboard-http",
		expectedCases: 11,
		group: "ui",
		file: suite.oauthDashboard,
		promise:
			"Bind authorization callbacks to signed short-lived cookies and require the original dashboard session before exchanging a code",
		surfaces: [],
		boundary:
			"production dashboard HTTP handler, owner controller, SDK and real SQLite; controlled API service binding and external authorization server",
		notApplicable:
			"HTTP requests do not establish browser SameSite behavior or native service-binding authorization.",
	},
	{
		id: "browser-vault-detail",
		group: "browser",
		file: suite.browserVaultDetail,
		promise:
			"Retry a refused credential save, clear the accepted token while the read is pending, and confirm erasure",
		surfaces: ["ui"],
		notApplicable: "Secret field lifetime and confirmation focus are dashboard behavior",
		boundary:
			"Chrome and the production dashboard Worker use controlled API replies to exercise renewed sign-in with the Vault and connection preset intact. The test also checks same-key retry, the blank disabled password field before read-back, token replacement, and cancelling each deletion without a write while returning focus to its trigger.",
	},
	{
		id: "oauth-reservation-visibility",
		group: "ui",
		file: suite.oauthVault,
		promise:
			"Keep a reserved credential visible and recoverable when setup requires manual client registration",
		surfaces: ["ui"],
		boundary:
			"Effect UI vault view, real form submission, credential and vault queries; controlled dashboard setup refusal and fresh public API reads",
		notApplicable: "The Dashboard shows the reserved credential and guides manual client setup",
	},
	{
		id: "oauth-dashboard-form",
		expectedCases: 5,
		requiredClauses: ["scope-settings-to-resource"],
		group: "ui",
		file: suite.oauthForm,
		promise:
			"Keep OAuth settings scoped to the resource, discard stale replies and retry manual setup with the reserved credential, exact callback and cleared secret",
		surfaces: ["ui"],
		boundary:
			"Production Vault OAuth form with BrowserHost, real form submission and controlled dashboard HTTP responses",
		notApplicable: "The retry, callback display and secret field are Dashboard controls",
	},
	{
		id: "coding-task-worker",
		feature: "coding-task",
		group: "machines",
		file: suite.machines,
		promise:
			"Copy mounted source files into the workspace, fix and test the project, and retain independently runnable versions",
		surfaces: ["api"],
		boundary:
			"authenticated HTTP, native Workers, storage and Linux workspaces with a scripted model; downloaded code is rerun in an independent Node process",
	},
	{
		id: "model-usage-provider-cancellation",
		expectedCases: 2,
		group: "api",
		file: suite.providerUsage,
		promise:
			"Send no provider HTTP request after an interrupted or replaced turn finishes accounting admission",
		surfaces: [],
		boundary:
			"real pinned provider SDK and HTTP transport, production accounting adapter and controlled private admission replies",
		notApplicable:
			"This shared dispatch guarantee does not qualify a public ledger or client surface.",
	},
	{
		id: "model-usage-provider-retries",
		requiredClauses: ["none", "admission", "settlement"],
		group: "api",
		file: suite.providerUsage,
		promise:
			"Admit every provider HTTP attempt, retain unknown earlier receipts and stop retries when accounting refuses or fails",
		surfaces: [],
		boundary:
			"real pinned provider SDK and guarded HTTP transport, production accounting adapter and counted private recorder",
		notApplicable:
			"Provider dispatch is shared backend machinery; this check does not qualify public ledger storage or a client surface.",
	},
	{
		id: "ui-schedule-session",
		group: "ui",
		file: suite.ui,
		promise:
			"Schedule the first task with admitted versions, paths and credential pins, requiring explicit vault approval for machine access",
		surfaces: ["ui"],
		boundary:
			"dashboard DOM, production dashboard Worker and HTTP/domain handlers; independently read saved automation and unchanged source session",
		notApplicable: "Only the dashboard offers the session scheduling link",
	},
	{
		id: "ui-automation-context",
		group: "ui",
		file: suite.ui,
		promise:
			"Keep dashboard Automation selections and uploaded bytes after a lost save reply, and preserve a concurrent edit when saving a different field",
		surfaces: ["ui"],
		notApplicable: "This journey exercises the dashboard draft, selection controls and conflict UI",
		boundary:
			"dashboard DOM, production dashboard Worker and HTTP/domain handlers; bounded runtime, not scheduled agent execution",
	},
	{
		id: "browser-automation-default-environment",
		group: "browser",
		file: suite.automationPreviewBrowser,
		promise:
			"Verify the default Environment before saving a new Automation and preserve the task on retry",
		surfaces: ["ui"],
		notApplicable: "The implicit selection and its recovery are dashboard interactions",
		boundary:
			"Chrome holds the default Environment's exact read then receives a 503. Create stays disabled with zero writes. Retrying the same Environment lets the original task save exactly once. An independent SDK read verifies the Agent revision, Environment and task.",
	},
	{
		id: "browser-automation-preview",
		group: "browser",
		file: suite.automationPreviewBrowser,
		promise:
			"Preview recurring and one-time schedules, choose a time zone by city, and switch back to on demand",
		surfaces: ["ui"],
		notApplicable: "The dashboard previews unsaved firings and updates visible run history",
		boundary:
			"At phone width, Chrome enters the task and selects the trigger with the keyboard before workspace setup. Refresh loads newly created resources and preserves the draft. Chrome chooses a time zone by city, previews recurring and one-time firings across a clock change, and clears an invalid preview. The Agent picker preserves its saved revision while the read is held and a newer revision arrives. Independent HTTP reads verify the saved schedule and Agent revision, edited workspace, preserved task, and linked Session.",
	},
	{
		id: "browser-automation-workflow",
		feature: "automation-workflow",
		group: "browser",
		file: suite.automationWorkflowBrowser,
		promise: "Preview a draft workflow, replay an approved run, and cancel a delegated run",
		surfaces: ["ui"],
		notApplicable: "This journey drives the dashboard workflow editor and run trace",
		boundary:
			"Chrome builds conditions from scalar and nested sample data, distinguishes text from boolean values, and checks a numeric threshold. Previews take both branches without writing a run or Session. Cancel offers to keep or discard edited workflow drafts. Same-document sign-in recovers an accepted manual run and an accepted replay by explicit retry with the original keys and replay starting node. The Dashboard recovers an approval after its response is lost and follows the replay through a transient running state. Independent SDK reads verify the saved boolean condition, replay input and lineage, and cancellation of both runs.",
	},
	{
		id: "browser-workflow-save-recovery",
		feature: "automation-workflow",
		group: "browser",
		file: suite.workflowSaveRecoveryBrowser,
		promise: "Recover the saved Workflow draft through renewed sign-in",
		surfaces: ["ui"],
		notApplicable: "The dashboard owns draft retention and sign-in recovery",
		boundary:
			"Chrome holds the initial save response after the API commits the graph and prompt. The original tab keeps the YAML and prompt through sign-in. The explicit retry sends the same revision and fields, and an independent SDK read verifies the exact original saved revision. A concurrent graph change stays saved and leaves the local draft editable.",
	},
	{
		id: "browser-workflow-approvals",
		feature: "automation-workflow",
		group: "browser",
		file: suite.workflowApprovalsBrowser,
		promise: "Review and approve the exact pending workflow from the narrow inbox using a keyboard",
		surfaces: ["ui"],
		notApplicable: "The dashboard owns inbox navigation, focus, and approval feedback",
		boundary:
			"Chrome reviews the exact run, returns to two waiting approvals, and uses the keyboard to approve one. Focus moves to the receipt link and Enter opens the saved result and path. A recorded HTTP call and independent SDK reads confirm the selected run and the other waiting run. If the approval response is lost, the inbox reads the recorded outcome for that visit and preserves errors for conflicting decisions.",
	},
	{
		id: "automation-workflow-operators",
		feature: "automation-workflow",
		group: "mcp",
		file: suite.mcp,
		promise: "Approve a run, resume it with a signal token, and calibrate its recorded decision",
		surfaces: ["mcp", "sdk"],
		boundary:
			"An independent MCP client uses production handlers for approval, delivery and calibration. The SDK retrieves and consumes the signal token and checks the persisted outcome.",
	},
	{
		id: "workflow-tool-custody",
		feature: "automation-workflow",
		group: "project",
		file: suite.automationWorkflowTools,
		promise:
			"Check draft tool access, call scoped tools, and route oversized credentialed HTTP responses to the error path",
		surfaces: ["api"],
		boundary:
			"Production Workerd calls an independent MCP and HTTP fixture. The draft check reports a missing tool and mismatched scope without invoking either. While the upstream holds an HTTP response, the run list and both detail routes return the same running workflow. Saved execution verifies rendered arguments, one request per HTTP action, both overflow receipts, and credential custody.",
	},
	{
		id: "workflow-tool-dispatch-restart",
		feature: "automation-workflow",
		group: "project",
		file: suite.automationWorkflowTools,
		promise: "Report an unconfirmed MCP write without repeating it after a Worker crash",
		surfaces: ["api"],
		boundary:
			"Native Workerd crashes after a credentialed MCP tool accepts a write and before its reply. Same-stage recovery reports the error exit and one upstream write. A fresh run records its own write and result.",
	},
	{
		id: "workflow-native-webhook-sources",
		feature: "automation-workflow",
		group: "project",
		file: suite.inboundIntegrations,
		promise: "Run a selected workflow once for each configured native webhook source",
		surfaces: ["api"],
		boundary:
			"Production Workerd imports and replaces endpoint secrets for Clerk, Resend, Polar, Stripe and Paddle. Independent signers exercise event selection, secret replacement, signed retries and stored workflow results.",
	},
	{
		id: "workflow-approval-restart",
		feature: "automation-workflow",
		group: "project",
		file: suite.inboundIntegrations,
		promise: "Recover a waiting workflow and its recorded agent answer after a Worker crash",
		surfaces: ["api"],
		boundary:
			"A signed Discord interaction starts a real agent step. A same-stage Workerd restart preserves its answer and waiting approval. Independent HTTP reads check the linked Session and Discord receives the approved result.",
	},
	{
		id: "workflow-judgment-custody",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.workflowJudgment,
		promise: "Run a stored decision using its provider credential and refuse it after revocation",
		surfaces: ["api"],
		boundary:
			"Native Workerd forwards the request through the credential-owning Worker to a controlled TypeSafe endpoint. After revocation the saved graph reaches its fallback after two refusals. The provider trace confirms it receives no request with the revoked credential.",
	},
	{
		id: "workflow-agent-repeat-restart",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.workflowJudgment,
		promise: "Use a fresh agent reply on a repeated workflow step after a Worker crash",
		surfaces: ["api"],
		boundary:
			"Native Workerd restarts at the approval between agent visits. Independent model and judge endpoints supply distinct replies, and HTTP run receipts confirm the second Session, exact reply and exit.",
	},
	{
		id: "workflow-worker-retiring-classes",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.workerRetirement,
		promise: "Omit unused retiring Durable Object classes from a fresh local Worker",
		surfaces: ["api"],
		boundary:
			"Native Workerd serves the active object. The namespace inventory omits the retiring class, and its HTTP endpoint returns 404.",
	},
	{
		id: "workflow-worker-retiring-storage",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.workerRetirement,
		promise: "Keep existing retiring objects readable after a same-stage local Worker crash",
		surfaces: ["api"],
		boundary:
			"Native Workerd writes to the object before retirement. After a crash and restart, the class remains deployed and an HTTP read returns the saved value.",
	},
	{
		id: "workflow-platform-lineage",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.automationWorkflows,
		promise: "Deliver a delegated workflow's completion without restarting its parent",
		surfaces: ["api"],
		boundary:
			"Production Workerd delivers the child and parent completions to an independent subscriber. HTTP run history confirms that the parent ran once.",
	},
	{
		id: "workflow-http-dispatch-restart",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.automationWorkflowRestarts,
		promise: "Report an unconfirmed HTTP write after a Worker crash and avoid a repeat dispatch",
		surfaces: ["api"],
		boundary:
			"Native Workerd crashes after an independent HTTP receiver has read a POST and before it replies. A same-stage restart reports the error path and the receiver counts one request. A fresh firing reaches the receiver once and returns the saved result.",
	},
	{
		id: "workflow-schedule-restart",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.automationWorkflowRestarts,
		promise: "Run a one-time workflow once when its Worker restarts after the scheduled instant",
		surfaces: ["api"],
		boundary:
			"The Worker is down at the scheduled instant. After a same-stage restart, the production HTTP API shows one completed run in both histories and an exhausted schedule.",
	},
	{
		id: "workflow-pending-history-restart",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.automationWorkflowRestarts,
		promise: "Keep pending runs visible around an out-of-order result after a Worker restart",
		surfaces: ["api"],
		boundary:
			"Native Workerd approves a middle run, queues a later one, and restarts the same stage. HTTP history and detail verify the waiting runs, a subsequent approval, and the original firing time through completion.",
	},
	{
		id: "workflow-schedule-capacity-restart",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.automationWorkflowRestarts,
		promise: "Recover a delayed one-time firing after a Worker restarts and capacity is available",
		surfaces: ["api"],
		boundary:
			"Production Workerd reaches the firing limit and projects a retry. After a same-stage crash across the retry instant, HTTP history shows one run with the original scheduled time and an exhausted schedule.",
	},
	{
		id: "workflow-delivery-erasure-restart",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.automationWorkflowRestarts,
		promise: "Erase a retained delivery while preserving run history across a Worker crash",
		surfaces: ["api"],
		boundary:
			"Native Workerd deletes one retained input and restarts the same stage. Independent HTTP reads confirm deletion, replay refusal, the sibling input, and unchanged settled history.",
	},
	{
		id: "workflow-delegation-restart",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.automationWorkflowRestarts,
		promise: "Cancel a parent workflow and its waiting child after a Worker crash",
		surfaces: ["api"],
		boundary:
			"A same-stage Workerd restart recovers the child approval. Separate HTTP reads verify cancellation of the parent and child.",
	},
	{
		id: "workflow-large-child-results",
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.automationWorkflows,
		promise: "Finish a parent workflow whose accumulated child results exceed one storage row",
		surfaces: ["api"],
		boundary:
			"Native Workerd completes 48 sequential child runs with over 9 MB of combined multibyte results. Independent HTTP reads verify the last child, the parent outcome, and the exact child result in every recorded step.",
	},
	...(["sdk", "mcp", "cli", "yaml"] as const).map((surface): Journey => ({
		id: `automation-workflow-${surface}`,
		feature: "automation-workflow",
		group: "workflow-workerd",
		file: suite.automationWorkflows,
		usesPackageCandidates: true,
		promise:
			"Preview and save a typed workflow, replay and erase its delivery, and cancel a delegated run",
		surfaces: [surface],
		boundary:
			"Installed SDK or CLI, project YAML, or independent MCP client against native Workers. Separate HTTP reads check the graph, replay, delivery erasure, and parent and child cancellation.",
	})),
	{
		id: "browser-automation-inline-workspace",
		group: "browser",
		file: suite.automationPreviewBrowser,
		promise: "Create the first Agent and Environment from an Automation draft",
		surfaces: ["ui"],
		boundary:
			"At phone width, Chrome cancels a workspace form and creates both resources without leaving the draft. The original task, schedule and focus return, the saved resources are selected, and independent SDK reads confirm one Automation with those exact settings.",
		notApplicable: "This checks in-page dashboard setup and focus",
	},
	{
		id: "browser-automation-input-names",
		group: "browser",
		file: suite.automationInputNamesBrowser,
		promise: "Review and open the exact named resources configured for an Automation",
		surfaces: ["ui"],
		boundary:
			"Chrome opens the saved inputs panel, recovers a transient lookup, and checks the exact named File, Memory, Artifact-version and Skill-version links. It independently previews File bytes and the pinned Artifact bytes, and revisits the Automation after the SDK archives its Memory store. Resource HTTP reads begin when the disclosure opens.",
		notApplicable: "This is the dashboard view of the saved Automation inputs",
	},
	{
		id: "browser-automation-run-files",
		group: "browser",
		file: suite.automationRunFilesBrowser,
		promise: "Inspect the exact saved files on the Automation run that created them",
		surfaces: ["ui"],
		boundary:
			"At phone width, Chrome sees a file arrive without a reload. A follow-up turn, a second run, and a workflow step save the same filename with different bytes. Each Run shows the correct preview and reuse link, independently checked against SDK capture turns, file IDs, and bytes. Closed file panels make no output reads.",
		notApplicable:
			"This is the dashboard view of the files saved by an Automation task or workflow step",
	},
	{
		id: "browser-automation-archive",
		group: "browser",
		file: suite.automationArchiveBrowser,
		promise:
			"Confirm the exact Automation revision before stopping new runs and keep its saved run history",
		surfaces: ["ui"],
		boundary:
			"Phone-width Chrome cancels with Escape before any write and reopens the confirmation. A concurrent edit rejects the first reviewed revision. A fresh confirmation archives the newer revision without clearing the history filter. The exact saved Run can still be opened for both an Agent and a Workflow. Independent SDK reads verify future runs are refused and the original Agent Session and the Workflow result remain.",
		notApplicable: "The dashboard owns confirmation, keyboard focus and run history navigation",
	},
	{
		id: "browser-automation-run-history",
		group: "browser",
		file: suite.automationRunHistoryBrowser,
		promise:
			"Recover an Automation run after a lost reply and renewed sign-in, and return to the same filtered history page during investigation",
		surfaces: ["ui"],
		notApplicable: "The dashboard owns sign-in recovery and run history navigation",
		boundary:
			"Chrome uses one-row pages through production HTTP handlers and distinguishes the named Automation from its numbered run in the tab title. After reloading the linked Session, Chrome returns to the older run and refreshes its exact cursor. Phone-width sign-in keeps the same document, filter, and pending run, then focuses the explicit retry. Independent reads verify one Session for that request, the persisted failure of a later run, and Automation scope.",
	},
	{
		id: "browser-automation-create-recovery",
		group: "browser",
		file: suite.automationEditRetryBrowser,
		requiredClauses: ["scheduled", "on-demand"],
		promise: "Recover the original Automation after an unconfirmed creation and renewed sign-in",
		surfaces: ["ui"],
		notApplicable: "The dashboard owns the mounted creation form and renewed sign-in",
		boundary:
			"Chrome retains the original draft while sign-in runs in a second tab. After the Agent advances, an explicit retry sends the original body and key. An independent API read confirms that only the original Automation exists.",
	},
	{
		id: "browser-automation-edit-retry",
		group: "browser",
		file: suite.automationEditRetryBrowser,
		promise:
			"Recover an Automation edit after a lost save reply and renewed sign-in, then explicitly review a concurrent edit",
		surfaces: ["ui"],
		notApplicable:
			"The dashboard reconciles a saved draft and prompts before replacing another editor's value",
		boundary:
			"Chrome keeps the edit across sign-out and renewed sign-in after a lost reply and during conflict confirmation, then closes an unsaved edit without writing. An independent client verifies one Automation, one revision per accepted edit, and preservation of the other editor’s unrelated field.",
	},
	{
		id: "automation-scheduled-context",
		feature: "automation-scheduled-context",
		group: "machines",
		file: suite.machines,
		promise: features["automation-scheduled-context"].promise,
		surfaces: ["api"],
		boundary:
			"native Workers, Durable Object schedules, R2 and machine workspace; scripted model and local authenticated MCP server",
	},
	{
		id: "browser-automation-scheduled-context",
		feature: "automation-scheduled-context",
		group: "browser",
		file: suite.automationBrowser,
		promise: features["automation-scheduled-context"].promise,
		surfaces: ["ui"],
		boundary:
			"Chrome opens Automation setup from the selected saved File, fills the schedule, and selects the memory store and credential. Native alarms admit a run. The Chrome user refreshes Runs in place and follows the new row to its completed transcript. Independent reads confirm exact source bytes and stored memory; the MCP server confirms the call.",
	},
	{
		id: "automation-context-reuse",
		feature: "automation-context-reuse",
		group: "machines",
		file: suite.machines,
		promise: features["automation-context-reuse"].promise,
		surfaces: ["api"],
		boundary:
			"Native Workers and machine workspaces. A manual run after an HTTP edit uses a replacement MCP credential. Independent reads and a counted MCP server verify unchanged input bytes, shared memory and the earlier pin.",
	},
	{
		id: "browser-automation-context-reuse",
		feature: "automation-context-reuse",
		group: "browser",
		file: suite.automationBrowser,
		promise: features["automation-context-reuse"].promise,
		surfaces: ["ui"],
		boundary:
			"Chrome saves a follow-up message and chooses a replacement credential, retries a committed Run now, and opens the resulting run. Native Workers, Linux workspace, and independent Session and MCP observations verify the new pin and retained context.",
	},
	{
		id: "automation-schedule-cli-yaml",
		feature: "automation-scheduled-context",
		group: "coding-cli-yaml",
		file: suite.codingClients,
		usesPackageCandidates: true,
		promise: features["automation-scheduled-context"].promise,
		surfaces: ["cli", "yaml"],
		boundary:
			"Installed CLI uploads the file and previews, applies and reapplies a project YAML automation; native alarm and session execution, with independent file and memory reads and MCP server observations.",
	},
	{
		id: "automation-reuse-cli-yaml",
		feature: "automation-context-reuse",
		group: "coding-cli-yaml",
		file: suite.codingClients,
		usesPackageCandidates: true,
		promise: features["automation-context-reuse"].promise,
		surfaces: ["cli", "yaml"],
		boundary:
			"YAML authors the changed message and credential. The installed CLI previews, applies, and starts the new run with an idempotent request. Independent HTTP and MCP observations verify both Sessions and stored context.",
	},
	...(["sdk", "mcp"] as const).flatMap((surface): ReadonlyArray<Journey> =>
		(["schedule", "reuse"] as const).map((action): Journey => {
			const feature =
				action === "schedule" ? "automation-scheduled-context" : "automation-context-reuse"
			return {
				id: `automation-${action}-${surface}`,
				feature,
				group: "coding-sdk-mcp",
				file: suite.codingClients,
				usesPackageCandidates: true,
				promise: features[feature].promise,
				surfaces: [surface],
				boundary:
					surface === "mcp"
						? "An independent MCP client discovers tools, schedules the Automation and selects a replacement credential before starting the next run. HTTP and an external MCP endpoint independently verify both Sessions."
						: "The installed SDK uploads the file, schedules the Automation and selects a replacement credential before starting the next run. Independent file, memory, transcript and MCP observations verify both Sessions.",
			}
		}),
	),
	{
		id: "runnable-integration-examples",
		usesPackageCandidates: true,
		group: "clients",
		file: suite.clients,
		promise: "Run the SDK quickstart and generated integration examples with the installed clients",
		surfaces: ["sdk", "cli", "api"],
		notApplicable: "The example chooser generates executable SDK, CLI, and HTTP examples",
		boundary:
			"installed candidate packages and curl; production HTTP/domain with a bounded echo runtime",
	},
	{
		id: "ui-integration-examples",
		group: "ui",
		file: suite.ui,
		expectedCases: 3,
		promise:
			"Copy examples for the selected deployment and Agent version, including after immediate or delayed creation of the first Environment",
		surfaces: ["ui"],
		boundary:
			"happy-dom; production dashboard Worker and HTTP/domain; clipboard adapter, not native browser",
		notApplicable: "Only the dashboard offers the interactive example chooser",
	},
	{
		id: "browser-schedule-session",
		group: "browser",
		file: suite.browser,
		promise:
			"Schedule a completed session from Chrome, edit its automation without paging through Environments, and independently read its original task and pins",
		surfaces: ["ui"],
		boundary:
			"Chrome and production dashboard build, Worker and HTTP/domain; bounded echo runtime, not scheduled model execution",
		notApplicable: "Only the dashboard offers the session scheduling link",
	},
	{
		id: "browser-environment-setup",
		group: "browser",
		file: suite.browser,
		promise:
			"Create a restricted Environment with an allowlist and setup script in Chrome, and recover the draft after a package conflicts with its network policy",
		surfaces: ["ui"],
		boundary:
			"Chrome, production dashboard and HTTP/domain handlers. Optional setup stays collapsed on create and edit. A hidden draft keeps its packages and script while the network conflict stays visible. Independent API reads verify creation and an unrelated edit preserve the setup.",
		notApplicable: "This journey drives dashboard form validation and a saved Environment read",
	},
	{
		id: "browser-integration-examples",
		group: "browser",
		file: suite.browser,
		promise:
			"Open integration examples for current and historical agent revisions in Chrome with the actual deployment and environment",
		surfaces: ["ui"],
		boundary:
			"Chrome; production dashboard build, signed-cookie Worker and HTTP/domain; clipboard is covered separately by the DOM adapter",
		notApplicable: "Only the dashboard renders the example chooser",
	},
	{
		id: "model-usage-mcp",
		notApplicable: "Only MCP uses MCP protocol discovery and tool argument validation",
		group: "mcp",
		file: suite.mcp,
		promise:
			"Read recorded cost through the MCP protocol while retaining unavailable prices for unrecorded sessions",
		surfaces: ["mcp"],
		boundary:
			"independent MCP client and production MCP/HTTP/domain; admitted idle session, not model dispatch",
	},
	{
		id: "recorded-model-usage",
		notApplicable:
			"HTTP authorization and SDK reads are checked here; installed CLI/MCP queries and YAML runs have a separate native journey",
		group: "api",
		file: suite.usage,
		promise:
			"Read once-only usage receipts and immutable pricing without treating pending or unpriced requests as free",
		surfaces: ["api", "sdk"],
		boundary:
			"production HTTP and domain handlers with source SDK; controlled receipt writes, not provider dispatch",
	},
	{
		id: "model-usage-display",
		notApplicable: "Only the dashboard renders cost details and refresh controls",
		group: "ui",
		file: suite.usageUi,
		promise:
			"Keep unknown costs, pending requests, pagination and refresh failures visible beside a known model cost subtotal",
		surfaces: ["ui"],
		boundary:
			"Production model usage panel mounted with BrowserHost and the dashboard HTTP client; controlled API replies",
	},
	{
		id: "browser-custom-harness-usage",
		group: "browser",
		file: suite.browserCustomUsage,
		promise:
			"Read reported Session tokens and see that direct provider requests are excluded from receipt history",
		surfaces: ["ui"],
		boundary:
			"Chrome sends the task through the built dashboard and Workerd. A custom endpoint makes two requests to a scripted provider. Independent SDK reads check the Session tokens and empty receipt history.",
		notApplicable:
			"This journey verifies how the dashboard explains the scope of its receipt history",
	},
	{
		id: "browser-custom-managed-model",
		group: "browser",
		file: suite.browserCustomUsage,
		promise: "Create a custom Agent with a managed model and see the provider receipt in Usage",
		surfaces: ["ui"],
		notApplicable: "This journey covers the dashboard’s model suggestions and Usage panel",
		boundary:
			"Chrome drives the built Agent form and Session composer over Workerd. Separate harness and provider fixtures confirm which model was dispatched.",
	},
	{
		id: "pi-replies-only-restart",
		group: "project",
		file: suite.project,
		promise: "Keep a pinned Pi Agent replies-only after restarting its Session runtime",
		surfaces: ["api"],
		boundary:
			"authenticated HTTP, the same Workerd stage and retained Session, a scripted model recording tool declarations, and a default Agent that writes a control file",
		notApplicable:
			"The fixture drives the Workerd restart and verifies the resulting model requests through the API",
	},
	{
		id: "worker-bundle-boundary",
		group: "project",
		file: suite.project,
		promise:
			"Keep provider SDK code in the harness Worker and each Worker within its deployment limits",
		surfaces: [],
		boundary:
			"Production Worker bundles loaded cold in Node. Source maps cover eager and lazy code. The Pi Worker contains harness sources, and the sandbox Worker contains the Codemode runtime.",
	},
	{
		id: "worker-credential-bindings",
		group: "project",
		file: suite.project,
		promise: "Bind the API key to the API Worker and provider secrets to the harness Worker",
		surfaces: [],
		boundary:
			"The production Workerd configuration checks binding names, keeps credentials out of the sandbox, and checks that the API Worker catalog omits private provider headers and values.",
	},
	{
		id: "model-request-accounting",
		notApplicable:
			"Provider dispatch and durable receipts are server behavior; client queries and UI rendering have separate journeys",
		group: "project",
		file: suite.project,
		promise:
			"Record each generation across a native tool loop with its admitted price and exact token totals",
		surfaces: ["api"],
		boundary:
			"production native Workers and Durable Objects; local provider protocol server, real user tool response and independent receipt reads",
	},
	{
		id: "model-usage-admission-proof",
		group: "domain",
		file: suite.usageProof,
		promise: "Prove that the running session admits a request once and retains its price snapshot",
		surfaces: [],
		boundary:
			"Alchemy/Z3 over both production decisions and their aggregate rules; real-handler concurrent replay is a separate domain test",
	},
	{
		id: "model-usage-settlement-proof",
		group: "domain",
		file: suite.usageProof,
		promise:
			"Prove usage ownership, once-only settlement and matching receipt and session counters",
		surfaces: [],
		boundary:
			"Alchemy/Z3 over the production settlement decision and aggregate rules; concurrent actual-handler verification is separate",
	},
	{
		id: "model-usage-clients",
		usesPackageCandidates: true,
		group: "project",
		file: suite.project,
		promise:
			"Read per-request prices for a YAML-authored run through MCP and the installed CLI and SDK",
		surfaces: ["yaml", "cli", "sdk", "mcp"],
		boundary:
			"native Workers and machine, local provider protocol, installed CLI and SDK, and independent MCP client; exact saved prices and token totals",
		notApplicable:
			"This journey exercises authored runs and client reads; raw HTTP authorization and dashboard rendering have separate journeys",
	},
	{
		id: "model-usage-empty-display",
		group: "ui",
		file: suite.usageUi,
		promise:
			"Show unavailable cost for a session without recorded requests and defer request history reads",
		surfaces: ["ui"],
		boundary: "Production model usage panel mounted with BrowserHost; controlled API replies",
		notApplicable:
			"Only the dashboard renders cost availability and controls request history loading",
	},
	{
		id: "model-usage-zero-display",
		group: "ui",
		file: suite.usageUi,
		promise: "Display known zero model cost separately from unavailable pricing",
		surfaces: ["ui"],
		boundary: "Production model usage panel mounted with BrowserHost; controlled API replies",
		notApplicable: "Only the dashboard formats numeric prices for display",
	},
	{
		id: "installed-entrypoints",
		usesPackageCandidates: true,
		notApplicable: "Only the CLI and SDK distribute npm consumer entry points",
		group: "clients",
		file: suite.clients,
		promise:
			"Install candidate packages outside the checkout, verify SDK schema provenance, and exercise generated inbound clients",
		surfaces: ["cli", "sdk"],
		boundary:
			"installed candidate tarballs; supported Node; strict NodeNext consumer; synthetic HTTP verification of inbound requests and replies",
	},
	{
		id: "package-integrity",
		usesPackageCandidates: true,
		notApplicable: "Only the CLI and SDK are distributed as npm tarballs",
		group: "clients",
		file: suite.clients,
		promise: "Reject changed tarballs and ambiguous package identities",
		surfaces: ["cli", "sdk"],
		boundary: "exact candidate record and SHA-512 package bytes",
	},
	{
		id: "installed-journeys",
		usesPackageCandidates: true,
		group: "clients",
		file: suite.clients,
		promise:
			"Use installed clients for login, CRUD, retries, stale edits, version history and event streams",
		surfaces: ["cli", "sdk"],
		notApplicable: "The CLI and SDK are the installable packages covered by this journey",
		boundary:
			"Installed candidate tarballs over production HTTP and a bounded echo runtime. The server independently sees the directly iterated SDK event stream close with a read pending, while the same client can still read its Session.",
	},
	{
		id: "installed-download-caps",
		usesPackageCandidates: true,
		group: "clients",
		file: suite.clients,
		promise:
			"Accept private artifact and file content at the caller cap and cancel an oversized body while streaming",
		surfaces: ["sdk"],
		boundary:
			"installed Promise and Effect SDK tarball with a streamed authenticated HTTP response fixture",
		notApplicable: "The per-download cap is an SDK option",
	},
	{
		id: "installed-file-downloads",
		usesPackageCandidates: true,
		group: "clients",
		file: suite.clients,
		promise:
			"Retry a buffered file upload across SDK clients and download bytes by range and by validator",
		surfaces: ["sdk"],
		boundary:
			"installed Promise and Effect SDK; production HTTP/domain with in-memory file storage",
		notApplicable: "This journey exercises the two installed SDK interfaces for file transfers",
	},
	{
		id: "deployment-source",
		usesPackageCandidates: true,
		group: "clients",
		file: suite.clients,
		promise:
			"Select qualified release assets by default and use current main only for edge deploys",
		surfaces: ["cli"],
		boundary:
			"installed candidate CLI; GitHub release and ref fixtures observe the release manifest, pinned archives, and refusal without a release before any Cloudflare mutation",
		notApplicable: "Only the CLI deploys Checkfu",
	},
	{
		id: "managed-launcher-protocol",
		usesPackageCandidates: true,
		group: "clients",
		file: suite.clients,
		promise: "Check the launcher protocol before fetching the pinned managed runtime",
		surfaces: ["cli"],
		boundary: "installed candidate CLI; recorded runtime archive request",
		notApplicable: "Only the CLI deploys Checkfu",
	},
	{
		id: "ui-session-admission",
		group: "ui",
		file: suite.ui,
		promise: "Correct a refused session without losing the form or admitting partial state",
		surfaces: ["ui"],
		notApplicable: "The dashboard preserves this editable form across a refusal",
		boundary:
			"happy-dom; production router/forms, signed-cookie Worker and HTTP/domain; not a browser",
	},
	{
		id: "browser-repository-setup",
		group: "browser",
		file: suite.browserRepositorySetup,
		promise:
			"Paste repository links, save the intended branch or commit, and clear a token when switching repositories",
		surfaces: ["ui"],
		boundary:
			"Chrome corrects an invalid branch, subpage and mount path, and recognizes full-SHA commit and file links. The private token survives a paste for the same repository and is absent from the write for a different repository. Independent reads verify the saved repository and checkout.",
		notApplicable: "Live field feedback and correction within the form are dashboard behavior",
	},
	{
		id: "browser-environment-handoff",
		group: "browser",
		file: suite.browserAdmission,
		promise: "Start a Session in the chosen Environment and refuse archived Environment links",
		surfaces: ["ui"],
		boundary:
			"Chrome opens a saved Environment with a duplicate name and follows Start session. Independent SDK read confirms the exact Environment ID. After archive, a saved link leaves submission disabled.",
		notApplicable: "The Environment to Session navigation is dashboard behavior",
	},
	{
		id: "browser-session-inline-setup",
		group: "browser",
		file: suite.browserAdmission,
		promise: "Choose or create the Agent and Environment without leaving a Session draft",
		surfaces: ["ui"],
		boundary:
			"Chrome cancels an inline editor, corrects a model refusal, and recovers a lost Agent creation after a refused retry. A fresh draft requires explicit choices when the Agent list is incomplete or the workspace has multiple choices. Independent SDK reads verify the exact Agents and Environments for both Sessions, the mounted Memory store, and the preserved task.",
		notApplicable: "The inline editor and its draft are dashboard behavior",
	},
	{
		id: "browser-session-admission",
		feature: "skill-inspection",
		group: "browser",
		file: suite.browserAdmission,
		promise:
			"Show invalid Skill content in Session and Automation setup, then save a valid pinned version without losing the draft",
		surfaces: ["ui"],
		boundary:
			"Chrome, production dashboard build and signed-cookie Worker, real HTTP/domain admission; independent SDK reads of saved task, automation and mounted resources; no submissions for invalid selections; historical Artifact and Skill links read the mounted revisions; fixture agent runtime",
	},
	{
		id: "ui-task-start",
		group: "ui",
		file: suite.ui,
		promise:
			"Create missing setup inline and recover a committed first task without duplicate sessions or messages",
		surfaces: ["ui"],
		boundary:
			"happy-dom; production routing, signed-cookie Worker and HTTP/domain; lost committed response; not agent execution",
		notApplicable:
			"The dashboard alone creates inline setup forms; initial-message recovery for other clients has independent coverage",
	},
	{
		id: "browser-dashboard-auth",
		group: "browser",
		file: suite.browserAuth,
		expectedCases: 4,
		promise:
			"Recover from a wrong deployment key without losing the sign-in destination, preserve drafts during revalidation, and return to an Artifact after protected reads ask for sign-in",
		surfaces: ["ui"],
		boundary:
			"Chrome, built dashboard and signed-cookie Worker; independent cookie status and API dispatch checks after a wrong key, a controlled revalidation delay, and protected Artifact reads",
		notApplicable: "Sign-in navigation and in-progress dashboard drafts belong to the browser",
	},
	{
		id: "browser-dashboard-theme",
		group: "browser",
		file: suite.browserAuth,
		promise: "Apply the chosen dashboard theme and restore it after a reload",
		surfaces: ["ui"],
		boundary:
			"Chrome reads the rendered page, sidebar and text colors from the production bundle before toggling, after switching, and after reloading.",
		notApplicable: "The dashboard theme is a browser preference",
	},
	{
		id: "browser-agent-conflict",
		notApplicable: "Only the dashboard signs in and navigates through browser history",
		group: "browser",
		file: suite.browser,
		promise: "Sign in, resolve an agent edit conflict and revisit the saved version in Chrome",
		surfaces: ["ui"],
		boundary:
			"Chrome, production dashboard build, real Worker handler and API domain, loopback origin",
	},
	{
		id: "browser-memory-create",
		group: "browser",
		file: suite.browserMemory,
		promise: "Correct an invalid path, then open the newly saved memory in Chrome",
		surfaces: ["ui"],
		boundary:
			"Chrome verifies that an invalid path stays in the form before any write. The production HTTP handlers save the corrected path, and an independent SDK read checks the store, note identity, and exact content.",
		notApplicable: "Opening the new entry is a dashboard navigation behavior",
	},
	{
		id: "browser-memory-session-handoff",
		group: "browser",
		file: suite.browserMemory,
		promise:
			"Start from a Memory store and keep its reviewed read-only mount in a Session and its Automation",
		surfaces: ["ui"],
		boundary:
			"Chrome follows the store action, reviews access, and starts a Session and Automation. Independent SDK reads verify the exact store, access, workspace, and saved task. The spawned Session can read the original note through its mounted filesystem and a write returns EROFS. Archiving another store as the checked draft submits produces a real 409 and preserves the draft. A fresh form also warns and disables submission for the archived store.",
		notApplicable:
			"The handoff carries a Memory store from its dashboard into user-reviewed Session setup",
	},
	{
		id: "browser-memory-automation-handoff",
		group: "browser",
		file: suite.browserMemory,
		promise: "Start an Automation directly from a Memory store without granting write access",
		surfaces: ["ui"],
		boundary:
			"Phone-width Chrome reviews the Memory mount, saves the Automation, and starts a run. An independent SDK read verifies the exact Agent, Environment, store, access and task. The mounted note retains its bytes and rejects writes. Archiving a store during another save blocks creation until the user replaces the mount, and the recovered draft retains its task.",
		notApplicable: "This journey verifies the dashboard handoff and draft recovery",
	},
	{
		id: "browser-memory-folders",
		group: "browser",
		file: suite.browserMemory,
		promise:
			"Find a Memory beyond the first page, keep an existing draft, and create a note in the selected folder",
		surfaces: ["ui"],
		boundary:
			"Chrome with production HTTP handlers and the Memory index. New memory moves keyboard focus to the editor below the list. Filtering includes nested entries, excludes a similarly named sibling, and keeps an existing draft. At phone width the full nested path, size, and update time fit without horizontal scrolling. An independent SDK verifies the exact link and saved note.",
		notApplicable:
			"This journey covers the dashboard filter, editor draft, and breadcrumb behavior",
	},
	{
		id: "browser-memory-conflict",
		group: "browser",
		file: suite.browserMemory,
		promise:
			"Keep new and edited memory drafts through renewed sign-in and require a deliberate overwrite",
		surfaces: ["ui"],
		boundary:
			"Chrome, production dashboard, real cookie sign-out and HTTP/domain; independent SDK reads and write hashes verify the reviewed version",
		notApplicable: "The editable draft and overwrite confirmation are dashboard controls",
	},
	{
		id: "browser-file-upload",
		group: "browser",
		file: suite.browserFiles,
		promise:
			"Choose text and binary files with the keyboard and retry a task session without duplicating its files or first message",
		surfaces: ["ui"],
		boundary:
			"Chrome follows keyboard focus to the native single-file chooser and uploads through the production dashboard Worker and API. Independent SDK reads verify both file identities and bytes after a lost upload reply and a lost Session reply.",
		notApplicable:
			"Only the dashboard has a browser file picker; API and installed clients have separate file-transfer coverage",
	},
	{
		id: "browser-artifact-removal",
		group: "browser",
		file: suite.browserArtifactFiles,
		promise: "Review the full scope of Artifact removal and cancel from the keyboard",
		surfaces: ["ui"],
		boundary:
			"Chrome cancels unpublishing and deletion, restores focus, and keeps the pinned preview. Independent SDK reads verify the publication and document survive cancellation, then verify both versions and the document are unavailable after the confirmed deletion.",
		notApplicable: "The confirmation, keyboard recovery, and pinned preview are dashboard behavior",
	},
	{
		id: "browser-artifact-new-version",
		group: "browser",
		file: suite.browserArtifactFiles,
		promise: "Save a new Artifact version from Files while preserving older and untouched bytes",
		surfaces: ["ui"],
		boundary:
			"Chrome assembles a draft from saved Files. The API rejects a stale draft after a competing edit and recovers a lost success reply on exact retry. Independent SDK reads verify all three versions, retained bytes and media type, and private access.",
		notApplicable: "This journey covers the dashboard version editor and its draft recovery",
	},
	{
		id: "browser-artifact-first-upload",
		group: "browser",
		file: suite.browserArtifactFiles,
		promise: "Upload and select the first File directly from the Artifact setup",
		surfaces: ["ui"],
		boundary:
			"Chrome opens the empty Artifact catalog, uses its native File chooser and retries a lost upload reply in the same form. Production API reads verify one uploaded identity and the exact private version bytes. The Artifact is created once, after explicit submission.",
		notApplicable: "This is the dashboard's File chooser inside Artifact creation",
	},
	{
		id: "browser-artifact-from-file",
		group: "browser",
		file: suite.browserArtifactFiles,
		promise:
			"Recover private Artifact creation after a lost reply and expired sign-in, with the copied bytes intact",
		surfaces: ["ui"],
		boundary:
			"Chrome drives the Artifacts and Files entry points and refuses an invalid path. After the real create commits and its reply is lost, Chrome renews sign-in in place and explicitly retries the same request key. Independent SDK reads confirm one private version and verify the bytes after the source File is deleted.",
		notApplicable: "This journey drives the dashboard creation form and its navigation",
	},
	{
		id: "browser-artifact-session-handoff",
		group: "browser",
		file: suite.browserArtifactFiles,
		promise: "Use the viewed Artifact or Skill version in a new Session",
		surfaces: ["ui"],
		boundary:
			"Chrome shows the viewed Artifact version and previews its exact bytes. At phone width, its Skill panel ignores nested manifests, reports an invalid root manifest, and retains the exact valid version when its validation request needs renewed sign-in. The Skill stays usable as the file preview changes. Independent SDK reads verify the saved mount kinds, identities, and versions.",
		notApplicable: "This journey drives the dashboard route and Session form",
	},
	{
		id: "browser-artifact-automation-handoff",
		group: "browser",
		file: suite.browserArtifactFiles,
		promise: "Start an Automation draft from the exact Artifact or Skill version on screen",
		surfaces: ["ui"],
		boundary:
			"Chrome opens the reviewed older Artifact and the validated Skill directly in new Automation drafts without selecting a file. It recovers the exact Skill after sign-in. An independent API reads the saved mount and task, verifies no Session before Run now, and confirms the same mount on the Session opened by native Workers. Malformed and unavailable pins block submission.",
		notApplicable: "The dashboard selects the on-screen resource and opens its matching draft",
	},
	{
		id: "browser-artifact-files",
		group: "browser",
		file: suite.browserArtifactFiles,
		promise: "Find a file by path and preview its exact bytes across saved Artifact versions",
		surfaces: ["ui"],
		boundary:
			"Chrome filters the Artifact manifest and keeps the selected file when stepping between versions. It downloads the exact pinned bytes at phone width, retains a pin after an independent SDK publishes a new revision, then follows latest to the new bytes. SDK reads and observed requests check file identity.",
		notApplicable:
			"File layout, live manifest filtering and browser history are dashboard behavior",
	},
	{
		id: "browser-saved-file-search",
		feature: "saved-file-search",
		group: "browser",
		file: suite.browserFiles,
		promise:
			"Find a File outside the first page with the keyboard and attach it to a Session and an Automation",
		surfaces: ["ui"],
		boundary:
			"Chrome, production dashboard and HTTP handlers. Independent SDK reads check the selected File ID, exact bytes and absence of accidental writes while searching.",
	},
	{
		id: "browser-file-removal",
		group: "browser",
		file: suite.browserFiles,
		promise:
			"Review and delete the exact File, and recover a lost delete reply without losing the library filter",
		surfaces: ["ui"],
		boundary:
			"Chrome cancels by keyboard, changes the selected File while reviewing, then retries a committed delete after the response is lost. Independent SDK reads verify the original is gone and a same-name File and Artifact copy retain their bytes.",
		notApplicable: "This journey covers the confirmation, retry, and navigation in the dashboard",
	},
	{
		id: "browser-file-library",
		feature: "saved-file-search",
		group: "browser",
		file: suite.browserFiles,
		promise: "Find, preview and download a saved File, then use it and reopen it from a Session",
		surfaces: ["ui"],
		boundary:
			"Chrome with production dashboard and HTTP handlers. The File is outside the first page. Chrome verifies wide and narrow layout, original preview and download bytes, and browser Back. Closing details restores the Files tab title and returns keyboard focus to the exact File row or the preserved filter if the row is hidden. Independent SDK reads verify the mounted ID and both same-name uploads.",
	},
	{
		id: "browser-file-library-upload",
		group: "browser",
		file: suite.browserFiles,
		promise:
			"Upload a File, recover a lost reply through sign-in, then preview it and attach it to a Session",
		surfaces: ["ui"],
		boundary:
			"Chrome drops one File through the production dashboard and HTTP handlers. A multi-file drop uploads nothing, and dropping another File during the upload leaves the original in progress. At phone width, the long filename is announced while the reply is held, and Cancel fits before and after the lost reply. An expired-session refusal opens sign-in in place. A refused key leaves the upload parked. Successful sign-in reads the list and restores keyboard focus to Retry, which uses the original key only when selected. The saved filename, source, and size fit at phone width. Independent SDK reads confirm one File with the original bytes and a Session mounting that exact identity.",
		notApplicable: "The other surfaces use their own file-transfer entry points",
	},
	{
		id: "browser-task-start",
		group: "browser",
		file: suite.browser,
		promise:
			"Start a task from a saved agent revision with inline environment setup and retain its message and composer after reloading Chrome",
		surfaces: ["ui"],
		boundary: "Chrome, production Dashboard build, HTTP and domain with a bounded echo runtime",
		notApplicable: "Only the dashboard has browser reload and inline setup controls",
	},
	{
		id: "browser-transcript-timing",
		group: "browser",
		file: suite.browserTranscript,
		promise: "Read elapsed time for the corresponding turns as earlier Session history loads",
		surfaces: ["ui"],
		boundary:
			"Chrome compares both displayed durations with independent SDK reads of persisted turn start and stop events, including a turn on an earlier page.",
		notApplicable: "This verifies how the dashboard presents the public Session events",
	},
	{
		id: "browser-transcript-search",
		group: "browser",
		file: suite.browserTranscript,
		promise:
			"Find saved messages, retain the selection as earlier history loads, and copy the selected reply",
		surfaces: ["ui"],
		boundary:
			"Chrome through dashboard authentication and event cursor pagination. Independent API reads verify that copying either highlighted reply preserves its exact stored text and line breaks.",
		notApplicable: "Transcript search finds and highlights recorded messages in the dashboard",
	},
	{
		id: "browser-turn-inspection",
		group: "browser",
		file: suite.browserTranscript,
		promise: "Inspect and copy the recorded events for one model request from the transcript",
		surfaces: ["ui"],
		boundary:
			"Chrome opens a turn on a partial history page, loads its earlier activity, and switches to a different turn. Independent SDK reads verify the exact rendered and copied model events and recorded usage in each selection.",
		notApplicable: "This verifies the dashboard's inline inspection of existing Session events",
	},
	{
		id: "browser-transcript-latest",
		group: "browser",
		file: suite.browserTranscript,
		promise:
			"Jump from earlier Session history to the latest saved reply without submitting the draft",
		surfaces: ["ui"],
		boundary:
			"In a narrow Chrome viewport with a long persisted transcript, keyboard activation focuses the latest reply above the sticky composer. The document and unfinished draft stay in place, and an independent SDK read confirms no user message was sent. After archiving, the Conversation header still focuses the same reply.",
		notApplicable: "The dashboard controls viewport position and keyboard focus",
	},
	{
		id: "browser-environment-create-signin",
		group: "browser",
		file: suite.browserEnvironmentCreate,
		promise:
			"Keep a new Environment draft through sign-in and open the single accepted Environment",
		surfaces: ["ui"],
		boundary:
			"Chrome returns to a standalone draft after sign-in expires and confirms no write was sent. After a refused create it signs in without leaving the page and confirms the original fields and keyboard focus. After an accepted create needs renewed sign-in, Chrome reads the receipt automatically and opens the saved Environment. Independent SDK reads verify its fields and one resulting resource.",
		notApplicable: "This verifies standalone dashboard authoring and sign-in recovery",
	},
	{
		id: "browser-environment-automation-handoff",
		group: "browser",
		file: suite.browserEnvironmentArchive,
		promise:
			"Start an Automation draft on a reviewed Environment and recover if a linked Environment is archived",
		surfaces: ["ui"],
		boundary:
			"Phone-width Chrome opens an Environment's Automation draft and runs the saved Automation. Independent SDK reads verify the exact Environment and Agent on both the Automation and the Session it opens. An archived link blocks saving until the user chooses a replacement, with the task intact.",
		notApplicable: "This journey drives the Environment page link and Automation form",
	},
	{
		id: "browser-environment-edit-signin",
		group: "browser",
		file: suite.browserEnvironmentArchive,
		promise:
			"Keep an Environment draft through sign-in and review the latest revision before saving",
		surfaces: ["ui"],
		boundary:
			"Phone-width Chrome returns to the editor after sign-in expires without sending a write, then receives a refused save and keeps the edited name and setup script. A held latest read blocks saving until the user reviews a concurrent update. After another expiry, sign-in reads the accepted change and an independent SDK read confirms exactly one saved revision.",
		notApplicable: "This journey verifies the dashboard's in-place sign-in and draft recovery",
	},
	{
		id: "browser-environment-archive",
		group: "browser",
		file: suite.browserEnvironmentArchive,
		promise:
			"Review the saved Environment revision and resolve a dependent Automation before archiving",
		surfaces: ["ui"],
		boundary:
			"Phone-width Chrome cancels with Escape without sending a write. The exact reviewed version is refused after a concurrent edit, and a paused Automation prevents a second archive. The refusal focuses the link to the exact Automation. Chrome moves it to another Environment, returns to the original page, and archives after a fresh review. Agent archive links to the same dependent Automation. Independent SDK reads verify the archived Environment, retained Agent and Session, and transferred Automation.",
		notApplicable: "The dashboard owns the archive confirmation, cancellation and keyboard focus",
	},
	{
		id: "browser-resource-name-search",
		group: "browser",
		file: suite.browserResourceNameSearch,
		promise: "Find Agents and Environments by name across the full catalog",
		surfaces: ["ui"],
		boundary:
			"Phone-width Chrome searches with the keyboard from an older page, checks literal name matches, includes an archived match, clears the query with focus preserved, and opens a linked Agent search. Independent SDK reads check the returned resource IDs and confirm the Environment is outside the unfiltered first page.",
		notApplicable: "This journey exercises dashboard search, page navigation and keyboard focus",
	},
	{
		id: "browser-workspace-name-picker",
		group: "browser",
		file: suite.browserWorkspaceNamePicker,
		promise: "Find a saved workspace resource while authoring a Session or Automation",
		surfaces: ["ui"],
		boundary:
			"Phone-width Chrome finds Agents and Environments beyond the first 100 rows. Starting a Session waits while the exact Environment read is held. Dismissing an unsuccessful search preserves the existing choice, and scheduling from the Session keeps its historical Agent revision. Independent SDK reads verify the saved Environment, Agent revision and task.",
		notApplicable:
			"This journey covers dashboard search and the selected resource review during authoring",
	},
	{
		id: "browser-agent-archive",
		group: "browser",
		file: suite.browser,
		promise: "Review the exact saved Agent revision before archiving it",
		surfaces: ["ui"],
		boundary:
			"Chrome measures the archive confirmation's text contrast in both themes at rest and on hover. At phone width, Escape cancels without an archive request, a concurrent edit leaves the newer Agent active, and confirming the updated revision removes it from the active list. Independent SDK reads verify saved state.",
		notApplicable:
			"This verifies the dashboard confirmation and keyboard focus around Agent archive",
	},
	{
		id: "browser-agent-project",
		group: "browser",
		file: suite.browserAgentProject,
		promise: "Distinguish code examples and project export from the saved Agent's Session action",
		surfaces: ["ui"],
		boundary:
			"Phone-width Chrome verifies action placement, on-page examples for the saved revision, one ZIP download, and a Session draft pinned to that revision. The downloaded definition and lock are checked against independent SDK reads of the saved Agent.",
		notApplicable: "This verifies the dashboard actions for using and exporting the saved Agent",
	},
	{
		id: "browser-agent-revision-comparison",
		group: "browser",
		file: suite.browser,
		promise:
			"Compare a Session’s pinned Agent configuration with another exact revision in the dashboard",
		surfaces: ["ui"],
		boundary:
			"Chrome compares exact saved settings after a failed read, a newer save, and archive. An independent SDK supplies the expected snapshots.",
		notApplicable: "This verifies the dashboard’s in-place comparison of saved Agent revisions",
	},
	{
		id: "browser-agent-version-history",
		group: "browser",
		file: suite.browser,
		promise:
			"Open Agent history on demand, retry an older page, jump to a saved revision and start a Session from the selected version",
		surfaces: ["ui"],
		boundary:
			"Chrome with built dashboard and production Agent history, real version cursors and independent persisted Session pin reads; one older-page response is substituted",
		notApplicable: "The on-demand version picker is a dashboard control",
	},
	{
		id: "browser-agent-numbered-history",
		group: "browser",
		file: suite.browser,
		promise: "Open the numbered Agent revision shown in history when someone saves a newer version",
		surfaces: ["ui"],
		boundary:
			"Chrome focuses a numbered history link before an independent SDK updates the latest Agent. The link opens the displayed read-only revision and the current Agent action opens the newer version. While the saved revision's read is held, the picker shows that it is checking even after fetching the page with the newer revision. The SDK confirms the new Session uses the saved revision's exact instructions.",
		notApplicable: "The numbered history links are dashboard navigation",
	},
	{
		id: "browser-agent-save-and-test",
		group: "browser",
		file: suite.browser,
		promise: "Create or save a replies-only Agent and test the exact saved version",
		surfaces: ["ui"],
		boundary:
			"Chrome creates a replies-only Agent and saves an edit using the test action. Both open a pinned Session draft without the selected MCP test account. At phone width, the user inspects the saved instructions in a separate tab while keeping the task. The independent SDK advances the current version, verifies the exact version used by the single Session, and reads its committed reply.",
		notApplicable: "The save and test handoff is a dashboard action",
	},
	{
		id: "browser-agent-save-reauth",
		group: "browser",
		file: suite.browserAgentReauth,
		promise: "Recover an Agent save and test after the dashboard session expires",
		surfaces: ["ui"],
		boundary:
			"Chrome loses an accepted Agent create response, signs in in place, and retries with the original key and draft. It returns to an open Agent edit after sign-in expires. The editor stays on the latest-version check while a concurrent revision's read is held and sends no write. Chrome applies the retained changes to the newer revision and then tests it. An independent SDK verifies one Agent, the preserved concurrent edit, and one accepted update. Both test Session drafts open against their exact saved revisions.",
		notApplicable: "The editor and dashboard sign-in are browser controls",
	},
	{
		id: "browser-session-followup-reauth",
		group: "browser",
		file: suite.browserSessionNavigation,
		promise: "Recover an uncertain Session follow-up after signing in again",
		surfaces: ["ui"],
		notApplicable: "The recovery keeps a draft in the dashboard during sign-in.",
		boundary:
			"Chrome at a narrow viewport loses an accepted send response, signs in within the same Session, and focuses the restored draft. The browser tab uses the sign-in title until access is restored. An explicit retry reuses the original key and body. The API persists one message, and the next reply appears in the same document.",
	},
	{
		id: "browser-session-archive",
		group: "browser",
		file: suite.browserSessionArchive,
		promise: "Review and archive a waiting Session, then find its saved transcript in history",
		surfaces: ["ui"],
		boundary:
			"Chrome cancels archive with Escape, restores focus, and confirms a second review. Independent Workerd HTTP reads verify the pending tool survives cancellation, one archive request ends the Session, and excluded history can be reopened read-only.",
		notApplicable: "This verifies the dashboard confirmation and history controls.",
	},
	{
		id: "browser-session-list-return",
		feature: "session-title-search",
		group: "browser",
		file: suite.browserSessionNavigation,
		promise:
			"Read pinned Agent revisions, open history within an Agent, filter saved Sessions, and return to the same history",
		surfaces: ["ui"],
		boundary:
			"Chrome opens a Session from another page by its exact ID without scanning the list, handles an unknown ID, and returns to the same filtered page. It also finds an older title with a server request that retains status and resets the cursor, restores scoped Agent revision history after reloading a Session, and verifies archived Agent lookup, browser titles and narrow detail layout.",
	},
	{
		id: "browser-session-list-narrow",
		group: "browser",
		file: suite.browserSessionNavigation,
		promise: "Read a filtered Session list on a phone and open the intended Session by keyboard",
		surfaces: ["ui"],
		boundary:
			"At 390 pixels Chrome renders the complete Session and Agent names, pinned Agent link, exact update timestamp, status and turn count without horizontal overflow. Its accessibility tree retains one table, its headings and the Session link. Keyboard activation opens the seeded Session with its original filtered-list return link. The same table uses columns at desktop width.",
		notApplicable: "The responsive Session list is a dashboard view.",
	},
	{
		id: "browser-session-reuse-workspace",
		group: "browser",
		file: suite.browserSessionNavigation,
		promise: "Reuse a Session’s saved workspace in an editable draft",
		surfaces: ["ui"],
		boundary:
			"Chrome recovers a failed source read, opens a draft without admitting a Session, and starts a separate Session. Independent SDK reads verify the older Agent and Artifact pins, exact mount paths, read-only memory, selected MCP account, and spend limit.",
		notApplicable: "Opening and reviewing a draft from the Session page is a dashboard action.",
	},
	{
		id: "session-title-search-clients",
		feature: "session-title-search",
		group: "coding-sdk-mcp",
		file: suite.codingClients,
		promise:
			"Filter the full saved Session history by a literal title substring and traverse the matching pages",
		surfaces: ["api", "sdk", "cli", "mcp"],
		boundary:
			"Production Workerd API and D1, a real MCP Worker and isolated npm installs. A newer decoy would match an unescaped wildcard. HTTP verifies forward and backward cursors, the SDK iterates, and both CLI and MCP read the exact pages.",
		usesPackageCandidates: true,
	},
	{
		id: "saved-file-search-clients",
		feature: "saved-file-search",
		group: "coding-sdk-mcp",
		file: suite.codingClients,
		promise: features["saved-file-search"].promise,
		surfaces: ["api", "sdk", "cli", "mcp"],
		boundary:
			"Native Workerd API, D1, an independent MCP client, and installed SDK and CLI packages. Literal wildcard decoy, deleted File and cursor traversal verify exact matches.",
		usesPackageCandidates: true,
	},
	{
		id: "skill-inspection-clients",
		feature: "skill-inspection",
		group: "coding-sdk-mcp",
		file: suite.codingClients,
		promise: "Inspect the current and pinned Skill, then admit only the valid version from YAML",
		surfaces: ["api", "sdk", "cli", "mcp", "yaml"],
		boundary:
			"Native Workerd, installed SDK and CLI, and a real MCP Worker. YAML refuses the malformed current Skill and creates exactly one Session with the older pin. Independent API and MCP reads verify the stored mount.",
		usesPackageCandidates: true,
	},
	{
		id: "browser-session-diagnostics",
		group: "browser",
		file: suite.browser,
		promise:
			"Reopen session details in Chrome, show progress while the transcript loads, filter and inspect a saved event, and download the complete captured history",
		surfaces: ["ui"],
		boundary:
			"Chrome controls and native download; production dashboard Worker and HTTP/domain; independent SDK compares the inspected payload and every exported event identity",
		notApplicable: "Only the dashboard has a session details panel and browser trace download",
	},
	{
		id: "browser-session-tool-issues",
		group: "browser",
		file: suite.browserSessionToolIssues,
		promise:
			"Find failed and denied tool calls across the saved Session history and inspect their original details",
		surfaces: ["ui"],
		boundary:
			"Chrome and the production dashboard Worker with controlled saved tool events across two HTTP cursors",
		notApplicable: "Only the dashboard shows a list of tool calls to review in Session details",
	},
	{
		id: "ui-session-event-paging",
		group: "ui",
		file: suite.uiSessionDiagnostics,
		promise: "Page captured session events and disclose the selected JSON in its own row",
		surfaces: ["ui"],
		boundary:
			"Production dashboard component mounted with Effect UI BrowserHost; a 22-event fixture across two HTTP cursors",
		notApplicable: "The dashboard paginates the captured snapshot and opens the selected JSON",
	},
	{
		id: "ui-agent-conflict",
		group: "ui",
		file: suite.ui,
		promise: "Rebase a stale dashboard draft while preserving tools and historic versions",
		surfaces: ["ui"],
		boundary:
			"The dashboard displays YAML-authored operations and their permissions before and after rebase. A competing SDK editor and real HTTP/domain handlers verify both saved versions.",
		notApplicable: "The dashboard offers the explicit draft rebase control",
	},
	...(
		[
			["agents", "an Agent"],
			["environments", "an Environment"],
			["vaults", "a Vault"],
			["memory-stores", "a Memory Store"],
		] as const
	).map(([kind, resource]): Journey => ({
		id: `ui-${kind}-create-reauth`,
		group: "ui",
		file: suite.ui,
		promise: `Resume creating ${resource} after signing in again`,
		surfaces: ["ui"],
		boundary:
			"The mounted dashboard loses a create reply and renews the expired session. A retry reuses the original key, and changed input uses a fresh key. An independent SDK verifies saved records and recovery of the accepted receipt.",
		notApplicable: "Dashboard sign-in recovery preserves the open creation form",
	})),
	{
		id: "ui-memory-conflict",
		group: "ui",
		file: suite.ui,
		promise: "Keep a conflicting memory draft in the editor until the newer version is loaded",
		surfaces: ["ui"],
		notApplicable: "The dashboard keeps the unsaved editor text and offers the reload control",
		boundary: "happy-dom; independent competing SDK editor and HTTP/domain",
	},
	{
		id: "mcp-artifact-file-download-handoff",
		group: "mcp",
		file: suite.mcp,
		promise:
			"Use the download path supplied by MCP when a versioned Artifact file exceeds the tool limit",
		surfaces: ["mcp"],
		boundary:
			"Independent MCP client, production HTTP/domain and a versioned binary. The test follows the refusal’s authenticated content path and compares the original bytes after a newer revision is saved.",
		notApplicable:
			"The handoff starts at the MCP tool-result limit and downloads through the HTTP API",
	},
	{
		id: "mcp-uncertain-create",
		feature: "agent-create-recovery",
		group: "mcp",
		file: suite.mcp,
		promise: features["agent-create-recovery"].promise,
		surfaces: ["mcp"],
		boundary: "independent official MCP clients; protocol negotiation and production HTTP/domain",
	},
	{
		id: "mcp-agent-create-api-reply",
		feature: "agent-create-recovery",
		group: "mcp",
		file: suite.mcp,
		promise: "Recover a committed Agent by following the tool's same-key retry guidance",
		surfaces: ["mcp"],
		boundary:
			"Independent MCP client and production HTTP/domain. Lose the API reply after the commit, follow the MCP error's recovery guidance, and independently confirm a single unchanged Agent.",
	},
	...(["api", "cli", "sdk", "yaml"] as const).map((surface): Journey => ({
		id: `agent-create-recovery-${surface}`,
		feature: "agent-create-recovery",
		group: "clients",
		file: suite.clients,
		promise: features["agent-create-recovery"].promise,
		surfaces: [surface],
		...(surface === "api" ? {} : { usesPackageCandidates: true }),
		boundary: {
			api: "Standalone HTTP requests across a disconnected socket, with production HTTP/domain and an independent persisted Agent read",
			cli: "Installed CLI processes using the same request key over HTTP; production HTTP/domain and independent Agent reads",
			sdk: "Installed SDK exercises automatic transport retry; HTTP/domain refuses a changed payload with the original key",
			yaml: "Installed CLI stores an uncertain YAML create in its project lock, refuses a changed file and recovers the original from a new process",
		}[surface],
	})),
	{
		id: "browser-first-session",
		group: "browser",
		file: suite.browser,
		promise:
			"Create the first Session and both prerequisites in one draft through renewed sign-in, then reopen its saved transcript",
		surfaces: ["ui"],
		notApplicable: "This journey drives the dashboard's empty-state setup",
		boundary:
			"Chrome starts at sign-in, opens the first Session draft from the empty list, and recovers an unconfirmed Agent create and an accepted Environment receipt. After the Session create is accepted and its read needs renewed sign-in, Chrome reads that same Session in place without sending another create. Independent reads verify one of each resource, the exact saved input and reply, and the Session's Environment link.",
	},
	{
		id: "browser-session-handoff-recovery",
		group: "browser",
		file: suite.browser,
		promise: "Recover a broken Agent handoff without losing valid Session setup",
		surfaces: ["ui"],
		boundary:
			"Chrome rejects a malformed Agent pin and malformed or unpinned test-account links before any Session write. The recovery links retain the Environment and Memory, and preserve a valid historical Agent pin. An independent SDK checks the one explicitly started Session and its task and read-only mount.",
		notApplicable: "This is recovery from an invalid dashboard link",
	},
	{
		id: "browser-session-start-reauth",
		group: "browser",
		file: suite.browser,
		promise: "Sign in again during a Session start and recover the original Session and task",
		surfaces: ["ui"],
		notApplicable: "This journey verifies recovery of a dashboard draft across sign-in",
		boundary:
			"Chrome loses an accepted create response and its dashboard cookie. Sign-in keeps the same draft and waits for an explicit retry. HTTP observes the original key and body, and independent SDK reads confirm one Session, the pinned workspace, and one initial message.",
	},
	{
		id: "browser-session-spend-limit",
		feature: "session-spend-limit",
		group: "browser",
		file: suite.browser,
		promise:
			"Reject an invalid starting limit, recover a saved edit after losing its reply, and keep the draft if the edit failed",
		surfaces: ["ui"],
		boundary:
			"Chrome and the production dashboard and HTTP/domain handlers, with a simulated model and independent reads of both saved limits.",
	},
	{
		id: "browser-agent-create-recovery",
		feature: "agent-create-recovery",
		group: "browser",
		file: suite.browser,
		promise: features["agent-create-recovery"].promise,
		surfaces: ["ui"],
		boundary:
			"Chrome and the built dashboard, with invalid YAML draft recovery and a lost reply after the production HTTP/domain write; independent Agent reads",
	},
	{
		id: "browser-agent-replies-only",
		group: "browser",
		file: suite.browser,
		promise:
			"Carry the Replies only setting through guided agent authoring, YAML, and a new version",
		surfaces: ["ui"],
		boundary:
			"Chrome checks that the control and its tap label stay together at phone width, then exercises the shared YAML codec and production HTTP/domain. Independent SDK reads verify each saved version.",
		notApplicable: "Form and YAML tab switching is a dashboard workflow",
	},
	{
		id: "deployment-mcp-run",
		group: "mcp",
		file: suite.mcp,
		promise:
			"Discover a Deployment, start it, then retrieve and replay one settled run through MCP",
		surfaces: ["mcp"],
		boundary:
			"Independent MCP SDK and generated tools receive the blocking Automation ID from a refused Environment archive, then start and replay that Automation. A separate SDK reads the resulting Session.",
		notApplicable: "Only the MCP surface exposes tool discovery and tool calls",
	},
	{
		id: "authored-project-cli",
		usesPackageCandidates: true,
		group: "project",
		file: suite.project,
		promise:
			"Preview and apply a local YAML project, read its queued run, then prune missing source while preserving pinned history, output bytes and competing edits",
		surfaces: ["yaml", "cli"],
		notApplicable: "The installed CLI owns local project preview, apply, and prune",
		boundary:
			"Installed CLI with authored Markdown and YAML. Native Workers, Durable Objects, R2 and sandbox. Independent Session events anchor the completed Run read through the CLI, installed SDK and MCP. HTTP verifies saved output bytes.",
	},
	{
		id: "authored-project-mcp",
		usesPackageCandidates: true,
		group: "project",
		file: suite.project,
		promise:
			"Read CLI-authored pins and queued runs through MCP, then enforce one winning Agent revision when both clients edit it",
		surfaces: ["mcp"],
		notApplicable: "This journey exercises the MCP side of an edit against a CLI project",
		boundary:
			"Independent MCP client reads the pins and completed Run from the CLI-authored project, writes a competing edit and observes one winning revision. Native Workers and Durable Objects.",
	},
	{
		id: "provider-credential-custody",
		feature: "provider-model-binding",
		group: "provider-turns",
		file: suite.providerCredentials,
		promise:
			"Keep the pinned provider key through compatible Session runtime changes and explain revocation before recording another model request",
		surfaces: ["api"],
		boundary:
			"authenticated HTTP, actual Workers and Durable Objects, independent usage reads, and a scripted provider that records outgoing credential use",
	},
	{
		id: "api-session-spend-limit",
		feature: "session-spend-limit",
		group: "api",
		file: suite.sessionsApi,
		promise:
			"Reject reuse of a create key with a different limit and refuse edits to archived Sessions",
		surfaces: ["api"],
		boundary:
			"HTTP handlers and Session persistence. Independent reads check the saved amount, turn and archived state.",
	},
	{
		id: "harness-session-spend-limit",
		feature: "session-spend-limit",
		group: "provider-turns",
		file: suite.providerCredentials,
		requiredClauses: AGENT_HARNESSES,
		promise:
			"Stop a Session at its model spend limit, preserve files written before the stop, and continue after raising the limit",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, production Workers, SQLite Durable Objects and native containers. The provider fixture counts dispatches before and after the stop. Independent HTTP reads verify the ledger, retained history, and exact downloadable file bytes.",
	},
	{
		id: "session-spend-limit-unpriced",
		feature: "session-spend-limit",
		group: "provider-turns",
		file: suite.providerCredentials,
		requiredClauses: ["settled-unpriced-recovery"],
		promise:
			"Stop new model requests after a settled request with unknown cost, then resume only when the caller clears the limit and sends a new message",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP through production Workers and a harness running in a SQLite Durable Object. A scripted provider omits usage counts and cost from its first response. Independent HTTP reads confirm the stop reason, unchanged ledger and retained turn until fresh input.",
	},
	...(["sdk", "cli", "yaml", "mcp"] as const).map((surface): Journey => ({
		id: `session-spend-limit-${surface}`,
		feature: "session-spend-limit",
		group: "provider-turns",
		file: suite.providerCredentials,
		usesPackageCandidates: true,
		promise: "Create a Session with a limit, set it to zero, and clear it without starting a turn",
		surfaces: [surface],
		boundary:
			"Installed SDK, installed CLI with JSON or YAML, or MCP against production Workers. Authenticated HTTP independently checks the saved values and empty usage ledger.",
	})),
	{
		id: "harness-configured-gateway-protocols",
		feature: "provider-model-binding",
		group: "provider-turns",
		file: suite.providerCredentials,
		requiredClauses: AGENT_HARNESSES,
		promise:
			"Run native Responses, Messages and Chat Completions through a gateway configured in the deployment",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, native Workers and containers, a configured compatible gateway substitute, exact provider authentication and a settled receipt.",
	},
	{
		id: "harness-openrouter-protocols",
		feature: "provider-model-binding",
		group: "provider-turns",
		file: suite.providerCredentials,
		requiredClauses: ["pi", "codex", "claude-code", "opencode", "custom"],
		promise:
			"Use the same saved OpenRouter credential form to send a request over each harness’s provider protocol and record it under OpenRouter",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, native Workers and containers, exact Responses, Messages and Chat endpoint capture, and an independent usage request receipt.",
	},
	{
		id: "native-provider-credential-rejection",
		feature: "provider-model-binding",
		group: "provider-turns",
		file: suite.providerCredentials,
		requiredClauses: ["codex", "claude-code", "antigravity", "grok-build"],
		usesPackageCandidates: true,
		promise: "Explain a rejected model credential and stop automatic retries on native harnesses",
		surfaces: ["api", "cli", "yaml", "sdk", "mcp"],
		boundary:
			"Native Workers and containers, JSON and YAML commands from the installed CLI, a counted provider returning 401, an independent usage receipt, and identical committed errors through HTTP, CLI, SDK, and management MCP.",
	},
	{
		id: "harness-model-credential-custody",
		feature: "provider-model-binding",
		group: "provider-turns",
		file: suite.providerCredentials,
		requiredClauses: [...AGENT_HARNESSES, "deepseek-direct"],
		promise:
			"Use a saved compatible model credential in every harness and refuse a revoked credential before recording another request",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, production Workers, Durable Objects and vendor containers, scripted canonical provider endpoints, observed outgoing authentication and independent Session and usage reads.",
	},
	{
		id: "browser-provider-credential-custody",
		feature: "provider-model-binding",
		group: "browser",
		file: suite.browserCredentials,
		promise:
			"Add a write-only key inside the first Session and Agent editor, test the exact saved revision, and refuse a revoked key without another request",
		surfaces: ["ui"],
		boundary:
			"Chrome keeps both drafts in place, binds a first credential after its save reply is lost despite a same-name key, and creates a test Session pinned to the Agent revision holding a second key. Native Workers, Durable Objects, independent reads, and recorded provider calls verify both bindings, rejection and revocation.",
	},
	...(["sdk", "cli", "yaml", "mcp"] as const).map((surface): Journey => ({
		id: `provider-model-binding-${surface}`,
		feature: "provider-model-binding",
		group: "provider-turns",
		file: suite.providerCredentials,
		usesPackageCandidates: true,
		promise:
			"Bind an existing model credential when creating an Agent; use it and observe a revoked credential on the next turn",
		surfaces: [surface],
		boundary:
			"Installed clients or MCP against native Workers; authenticated HTTP manages the credential and independently reads the Agent, Session, transcript, and settled requests; a provider fixture counts actual requests",
	})),
	{
		id: "provider-credential-dispatch-guard",
		group: "api",
		file: suite.providerCredentialDispatch,
		promise: "Refuse a revoked key and reject its reuse even when callers reach custody directly",
		surfaces: [],
		notApplicable: "Tests credential custody directly over SQLite and a counted network boundary",
		boundary:
			"Production credential store with SQLite; a direct dispatch never reaches the network after revocation",
	},
	{
		id: "workflow-child-agent-completion",
		feature: "automation-workflow",
		group: "harness-automations",
		file: suite.harnessAutomations,
		promise: "Resume a parent workflow with the reply committed by its child agent",
		surfaces: ["api"],
		boundary:
			"Production Workerd, a Pi container with a scripted model, and independent HTTP reads of the parent result, child lineage and Session transcript.",
	},
	{
		id: "harness-github-branch",
		group: "harness-automations",
		file: suite.harnessAutomations,
		requiredClauses: AGENT_HARNESSES,
		promise: "Publish a branch from a private repository mount while refusing a read-only push",
		surfaces: ["api"],
		notApplicable: "The Session mount and Git egress policy are shared by the public clients.",
		boundary:
			"Authenticated Session HTTP, eight real harnesses and Linux workspaces, and an independent Git HTTP backend. Verify exact committed bytes, the only authenticated push, and no token in model requests or the Session transcript.",
	},
	{
		id: "harness-automation-handoff",
		feature: "harness-automation-handoff",
		group: "harness-automations",
		file: suite.harnessAutomations,
		requiredClauses: AGENT_HARNESSES,
		promise:
			"Run the same Automation for each harness with Agent instructions, Environment setup, GitHub, skills, uploads, a read-only Artifact, durable Memory, Code Mode, and tool search",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, real Workers and containers, provider context checks, counted MCP and Git calls, unattended OpenAPI refusal, and independent reads of Memory, captured files, and Artifact Data. A second Session reads the saved Artifact's original version after publication of a newer one and cannot modify it.",
	},
	{
		id: "harness-openapi-approval",
		group: "harness-connections",
		file: suite.harnessOpenApi,
		promise:
			"Approve a credentialed OpenAPI call after restart and read both typed JSON and text results in Code Mode on every harness",
		surfaces: ["api"],
		notApplicable:
			"The server connects to the external API. Approval and result presentation have separate client journeys.",
		boundary:
			"Authenticated HTTP, real Workers and containers, public parked and resumed events, and a counted endpoint that verifies the exact credential and path. Exact request counts, typed and text Code Mode results, and secret-free transcripts are verified.",
	},
	{
		id: "harness-automation-triggers",
		feature: "harness-automation-handoff",
		group: "harness-automations",
		file: suite.harnessAutomations,
		requiredClauses: AGENT_HARNESSES,
		promise:
			"Launch the same Automation on each harness from a real schedule and a signed webhook, keeping the pinned runtime and Memory after replacing its MCP credential",
		surfaces: ["api"],
		boundary:
			"Durable Object alarm, independently signed HTTP delivery, native runtimes, exact Vault token at the MCP boundary, original Model, Environment setup and uploaded bytes, durable cross-run Memory, and a duplicate delivery returning the same run.",
	},
	{
		id: "automation-schedule-failed-arming",
		group: "harness-automations",
		file: suite.scheduleArming,
		promise: "Roll back a failed alarm and fire a valid registration under the same name once",
		surfaces: [],
		boundary:
			"Native Workerd and the production Durable Object scheduler, driven through fixture HTTP. Reject an invalid callback, restart on the same storage, confirm the name is unused, and fire a valid alarm once.",
	},
	{
		id: "automation-schedule-failed-replacement",
		group: "harness-automations",
		file: suite.scheduleArming,
		promise: "Keep the earlier alarm when registering its replacement fails",
		surfaces: [],
		boundary:
			"Native Workerd and the production Durable Object scheduler, driven through fixture HTTP. Reject a replacement, stop before the original due time, and verify one firing on the restarted Worker.",
	},
	...(["cli", "yaml", "sdk", "mcp"] as const).map((surface) => ({
		id: `harness-automation-handoff-${surface}`,
		feature: "harness-automation-handoff" as const,
		...(surface === "mcp" ? {} : { usesPackageCandidates: true as const }),
		group: "harnesses" as const,
		file: suite.harnesses,
		promise: features["harness-automation-handoff"].promise,
		surfaces: [surface],
		boundary:
			"Author the Automation, run it idempotently, and submit a result through that surface. Independent reads verify one run and Session, pinned inputs, persistent Memory, and exact Session File and Artifact bytes.",
	})),
	{
		id: "harness-automation-handoff-ui",
		feature: "harness-automation-handoff",
		group: "browser",
		file: suite.handoffBrowser,
		promise:
			"Author a DeepSeek Automation with a selected Environment, read-only Artifact, and writable Memory, answer its paused tool, and read the saved Artifact in the dashboard",
		surfaces: ["ui"],
		boundary:
			"Chrome pastes the repository permalink, selects the Environment, authors the mounts and tool policy, follows the run, replies to the paused tool, and opens the saved file. Workerd reads the pinned Git revision after the default branch moves. Independent API reads confirm the checkout, Memory and Artifact.",
	},
	{
		id: "browser-agent-export-cli",
		group: "browser",
		file: suite.automationExportBrowser,
		usesPackageCandidates: true,
		promise:
			"Download an Agent project and use the installed CLI to preview and apply an edit to the same Agent",
		surfaces: ["ui", "cli", "yaml"],
		boundary:
			"Chrome downloads the saved Agent's project. The installed CLI previews the unchanged definition, previews an edit without advancing the version, and applies the edit once. Independent SDK reads verify the original Agent ID, new revision and unchanged Automation pin.",
		notApplicable: "Project export and reapply are a dashboard download and CLI authoring workflow",
	},
	{
		id: "browser-automation-export",
		group: "browser",
		file: suite.automationExportBrowser,
		usesPackageCandidates: true,
		promise:
			"Download a saved Automation and use the CLI to preview and apply a YAML edit to that same Automation",
		surfaces: ["ui", "cli", "yaml"],
		boundary:
			"Chrome downloads the project and shows the dry-run command. The installed CLI reads the downloaded lock and YAML, reports unchanged, previews a name edit without writing, and applies it once. An independent API read confirms the original identity, workflow graph, pinned Agent, Environment, and task.",
		notApplicable: "Project export and reapply are a dashboard download and CLI authoring workflow",
	},
	{
		id: "browser-automation-requested-result",
		group: "browser",
		file: suite.automationRunHistoryBrowser,
		promise:
			"Recover a first Run now request through renewed sign-in and follow its original result",
		surfaces: ["ui"],
		boundary:
			"At phone width, Chrome starts one run by keyboard and receives a sign-in error after the request commits. It renews sign-in in the same document, focuses Retry run and explicitly retries with the original key. Independent reads confirm one run and the exact original Session. The result, trigger and recorded time fit. The Run opens and focuses the exact pending tool request, accepts one result and returns to the Run. The old review link has no answer form after the request settles. Independent SDK reads confirm the request identity, saved result, terminal event and reply. The overview shows completion without leaving the page.",
		notApplicable: "This verifies live feedback after using Run now in the dashboard",
	},
	{
		id: "browser-automation-run-session-status",
		group: "browser",
		file: suite.automationRunHistoryBrowser,
		promise:
			"Follow a live Automation result and keep its original outcome when the linked Session continues",
		surfaces: ["ui"],
		boundary:
			"Chrome rereads the same Run after a temporary error, follows a tool pause, and recovers from a stale Run response. It opens the original task only on request and copies the original reply after the Automation changes and after later Session turns fail and succeed. Independent events confirm the original start and completion boundaries. A second run retains its exact failed turn after its follow-up succeeds.",
		notApplicable:
			"The dashboard joins the durable run and the linked Session lifecycle for display",
	},
	{
		id: "harness-replies-only",
		feature: "session-runtime-context",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Keep replies-only Agents free of Session tool use across every harness, a restart, and a runtime change",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP through actual Workers and SDK containers. Provider payloads preserve caller context and match workspace guidance to the available Session tools. The BYOH reference keeps metered model access, and the external MCP server receives zero calls from replies-only turns.",
	},
	{
		id: "harness-live-previews",
		feature: "live-reply",
		group: "harnesses",
		file: suite.harnesses,
		requiredClauses: AGENT_HARNESSES,
		promise:
			"Receive tentative reply text, cancel a second subscriber before it reads, and reconcile the first stream to the committed message",
		surfaces: ["api"],
		boundary:
			"Public SDK requests use actual Workers and native SDK containers. A held provider reply lets the SDK cancel an unread HTTP response before the first subscriber receives the committed reply. Chat Completions ends at EOF after the terminal frame.",
	},
	...(["sdk", "cli"] as const).map((surface): Journey => ({
		id: `live-reply-${surface}`,
		feature: "live-reply",
		group: surface === "sdk" ? "coding-sdk-mcp" : "coding-cli-yaml",
		file: suite.codingClients,
		usesPackageCandidates: true,
		promise:
			"Receive tentative text from the installed package, then read the final event and independently verify the saved reply",
		surfaces: [surface],
		boundary:
			"Installed SDK or CLI stream against native Workers and sandbox, held provider response, and independent HTTP history",
	})),
	{
		id: "live-reply-ui",
		feature: "live-reply",
		group: "browser",
		file: suite.codingBrowser,
		promise:
			"Show the reply while it arrives, replace the provisional row, and reload the saved reply once",
		surfaces: ["ui"],
		boundary:
			"Chrome on the native coding journey with a held provider response and independent HTTP history",
	},
	{
		id: "harness-preview-approval",
		feature: "tool-pause-live-reply",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Keep the preview transient across the tool pause and replace it with the committed reply after the caller answers",
		surfaces: ["api"],
		boundary:
			"public SDK Session stream and durable tool actions; a custom harness streams across two steps with separately held preview frames",
	},
	{
		id: "browser-session-tool-pause",
		feature: "tool-pause-live-reply",
		group: "browser",
		file: suite.browserSessionToolPause,
		promise:
			"Find a waiting Session in history, reopen it across reload, and observe one committed reply",
		surfaces: ["ui"],
		boundary:
			"Chrome drives the built dashboard and Workerd with a held custom harness stream. Independent HTTP reads verify waiting and resumption, one answer, one saved reply, the full turn duration, and the exact tool input and reply under their separate model requests.",
	},
	{
		id: "browser-tool-response-reauth",
		group: "browser",
		file: suite.browserSessionToolPause,
		promise: "Keep a tool response draft and retry it explicitly after dashboard sign-in",
		surfaces: ["ui"],
		boundary:
			"Chrome clears the dashboard cookie and Workerd refuses the first tool response. Sign-in stays inside the Session and restores the exact response without submitting it. The explicit retry sends the same body and key. Workerd commits one tool response and one reply, independently read over HTTP.",
		notApplicable: "This covers recovery of an unfinished dashboard response through sign-in",
	},
	...(["sdk", "cli"] as const).map((surface): Journey => ({
		id: `tool-pause-live-reply-${surface}`,
		feature: "tool-pause-live-reply",
		group: surface === "sdk" ? "coding-sdk-mcp" : "coding-cli-yaml",
		file: suite.toolPauseClients,
		usesPackageCandidates: true,
		promise:
			"Receive both previews, find the waiting Session, and submit the tool result once through the installed client",
		surfaces: [surface],
		boundary:
			"Installed package streams and answers through Workerd and the same held custom harness. Independent HTTP history checks the result and final reply.",
	})),
	...(
		[
			["api", "harnesses", suite.harnesses],
			["ui", "browser", suite.browserSessionToolPause],
			["sdk", "coding-sdk-mcp", suite.toolPauseClients],
			["cli", "coding-cli-yaml", suite.toolPauseClients],
			["mcp", "coding-sdk-mcp", suite.toolResultClients],
			["yaml", "coding-cli-yaml", suite.toolResultClients],
		] as const
	).map(([surface, group, file]): Journey => ({
		id: `tool-result-${surface}`,
		feature: "tool-result",
		group,
		file,
		promise: features["tool-result"].promise,
		surfaces: [surface],
		...(surface === "sdk" || surface === "cli" || surface === "yaml"
			? { usesPackageCandidates: true as const }
			: {}),
		boundary:
			surface === "mcp" || surface === "yaml"
				? "Workerd with a registered custom harness. Find the waiting Session, retry the same result, and verify the completed transcript through the client and independent HTTP."
				: "Workerd with a custom harness and a live client. Compare one accepted result and one committed message with the saved HTTP events.",
	})),
	{
		id: "sdk-application-tool-recovery",
		group: "coding-sdk-mcp",
		file: suite.toolRecoveryClients,
		usesPackageCandidates: true,
		promise: "Resume a paused application tool with the same durable result after process restart",
		surfaces: ["sdk"],
		notApplicable: "This verifies the SDK callback and application-owned result store.",
		boundary:
			"Fresh installed SDK processes share a private file store against a native Workerd Session. Delivery before and after a lost acknowledgement is checked through independent committed events. The fixture records one effect per invocation and zero callbacks for stale, foreign or archived pauses.",
	},
	{
		id: "native-harness-receipt-recovery",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Recover a dispatched provider receipt after a hard restart and complete the next turn once",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP with Workerd, a native container and a held provider stream. Crash and restart the same stage, then read both receipts and compare provider dispatches.",
		notApplicable:
			"The harness recovers receipts on the server. Client usage reads have separate journeys.",
	},
	{
		id: "pi-receipt-recovery",
		group: "machines",
		file: suite.piReceiptRecovery,
		promise:
			"Settle the original Pi request after a Worker crash and record the automatic retry and follow-up separately",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, two held provider responses, a same-stage Workerd crash, and independent reads of dispatches, transcript and durable receipts.",
		notApplicable:
			"The server recovers the original provider receipt. Installed clients and the dashboard exercise usage reads separately.",
	},
	{
		id: "native-malformed-tool-stream",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Settle a restarted Grok Build Session when its provider sends an invalid tool stream and allow a fresh turn",
		surfaces: ["api"],
		boundary:
			"Real Grok Build and Workerd, a saved custom tool result, a scripted invalid Chat Completions frame, and independent Session event and usage reads.",
		notApplicable: "The server owns provider stream validation and Session recovery.",
	},
	{
		id: "native-harness-interrupt-history",
		group: "harnesses",
		file: suite.harnesses,
		requiredClauses: ["codex", "claude-code", "antigravity", "grok-build"],
		promise:
			"Abort the provider request, retain published conversation roles, and reconcile usage when a dispatch is interrupted or final counts are missing",
		surfaces: ["api"],
		notApplicable:
			"Provider cancellation, history and missing usage are checked in the native runtime. Session interruption has separate journeys for each client.",
		boundary:
			"authenticated HTTP, actual native SDK containers, Durable Object history and receipts, and scripted providers confirming dispatch count, usage, and cancellation",
	},
	...surfaces.map((surface): Journey => ({
		id: `session-interruption-${surface}`,
		feature: "session-interruption",
		group:
			surface === "ui"
				? "browser"
				: surface === "api"
					? "machines"
					: surface === "cli" || surface === "yaml"
						? "coding-cli-yaml"
						: "coding-sdk-mcp",
		file:
			surface === "ui"
				? suite.browserSessionInterruption
				: surface === "api"
					? suite.machines
					: suite.codingClients,
		...(surface === "ui" || surface === "api" ? {} : { usesPackageCandidates: true }),
		promise: features["session-interruption"].promise,
		surfaces: [surface],
		boundary:
			"Production Workerd Session and held provider stream; independent provider cancellation and HTTP history reads. Chrome checks that the unfinished preview has no copy action, watches it disappear and reloads the saved follow-up.",
	})),
	{
		id: "opencode-session",
		feature: "session-runtime-context",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Keep an OpenCode session on its pinned agent version across turns and save exact workspace output bytes",
		surfaces: ["api"],
		boundary:
			"authenticated HTTP; real Alchemy Workers, OpenCode on Durable Object SQLite, workspace and R2; scripted Anthropic protocol",
	},
	{
		id: "opencode-catalog",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Refresh OpenCode tool discovery in a warm Session and run the approved call once after restart",
		surfaces: ["api"],
		notApplicable: "The warm catalog and restart are exercised inside the running Worker",
		boundary:
			"authenticated HTTP, same-stage Workerd restart, captured model tool declarations and a counted MCP endpoint",
	},
	{
		id: "opencode-history",
		group: "harnesses",
		file: suite.harnesses,
		promise: "Preserve published OpenCode context across a restart and omit interrupted turns",
		surfaces: ["api"],
		notApplicable: "The Worker restart and outgoing provider history are runtime boundaries",
		boundary:
			"authenticated HTTP; real OpenCode Durable Object and Worker restart; checks published and interrupted tool history at the scripted Anthropic provider boundary",
	},
	{
		id: "opencode-request-accounting",
		requiredClauses: ["retries-and-compaction", "later-request-failure"],
		notApplicable:
			"Separate journeys verify client queries and UI rendering. This checks provider dispatch and durable receipts.",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Attribute every OpenCode request to its initiating turn and retain settled usage after a later request fails",
		surfaces: ["api"],
		boundary:
			"Actual Workers and Durable Objects handle retries, context overflow, and a later provider failure. Read exact output bytes and compare settled receipts before and after a restart.",
	},
	{
		id: "deepseek-session",
		feature: "session-runtime-context",
		group: "harnesses",
		file: suite.harnesses,
		promise: "Run DeepSeek Harness and retain the conversation across turns",
		surfaces: ["api"],
		boundary:
			"authenticated HTTP; actual DeepSeek loop, Durable Object SQLite, scripted DeepSeek Messages provider",
	},
	{
		id: "messages-harness-request-accounting",
		group: "harnesses",
		file: suite.harnesses,
		expectedCases: 5,
		promise:
			"Record each model request, distinguish missing and zero token counts, and preserve receipts through interruption and restart",
		surfaces: ["api"],
		notApplicable:
			"Provider dispatch and token accounting run on the server. Clients read usage through separate journeys.",
		boundary:
			"authenticated HTTP, production Workers and Durable Objects, and an independent scripted provider that counts dispatches, reports cache usage, and observes cancellation",
	},
	{
		id: "deepseek-openrouter",
		feature: "deepseek-openrouter",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Run a routed OpenRouter model in DeepSeek and retain the conversation and reported charges",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, the DeepSeek SDK and Durable Object, and a scripted OpenRouter Messages stream with nullable counters.",
	},
	...(["cli", "yaml", "sdk", "mcp"] as const).map((surface): Journey => ({
		id: `deepseek-openrouter-${surface}`,
		feature: "deepseek-openrouter",
		group: "harnesses",
		file: suite.harnesses,
		...(surface === "mcp" ? {} : { usesPackageCandidates: true }),
		promise: features["deepseek-openrouter"].promise,
		surfaces: [surface],
		boundary: {
			cli: "Installed CLI selects the model, sends both turns and reads provider charges from the real Worker.",
			yaml: "YAML request bodies select the model and send the turns through the installed CLI, which reads the resulting charges.",
			sdk: "Installed SDK selects the model, sends both turns and decodes the reported charges.",
			mcp: "MCP client discovers Agent creation and uses the real tools to send both turns and read the resulting charges.",
		}[surface],
	})),
	{
		id: "browser-routed-model",
		feature: "deepseek-openrouter",
		group: "browser",
		file: suite.browserRoutedModel,
		promise: features["deepseek-openrouter"].promise,
		surfaces: ["ui"],
		boundary:
			"Chrome uses the Agent catalog and starts a Session in the built dashboard. A scripted provider and independent persisted reads verify both requests, recalled context and the reported usage.",
	},
	{
		id: "deepseek-receipt-recovery",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Recover a dispatched DeepSeek request after a Worker crash and record the next turn independently",
		surfaces: ["api"],
		notApplicable:
			"The server recovers the receipt after a Worker crash. Client usage reads have separate journeys.",
		boundary:
			"Authenticated HTTP, the DeepSeek SDK on Workerd, a same-stage restart, and provider dispatches compared with durable receipts.",
	},
	{
		id: "harness-output-cap",
		group: "harnesses",
		file: suite.harnesses,
		requiredClauses: AGENT_HARNESSES.filter((harness) => harness !== "custom"),
		promise: "Keep the partial reply on every built-in harness and start the queued message once",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, real harness runtimes, scripted provider limits, exact queued turn and Session history, and independent provider and receipt counts",
		notApplicable: "This case exercises Session history and queued input through HTTP",
	},
	{
		id: "deepseek-history",
		group: "harnesses",
		file: suite.harnesses,
		promise: "Retain a published DeepSeek tool pair across restart and omit the unpublished turn",
		surfaces: ["api"],
		notApplicable: "The Worker restart and outgoing provider history are runtime boundaries",
		boundary:
			"authenticated HTTP; real Workerd and Durable Object SQLite; scripted DeepSeek Messages provider",
	},
	{
		id: "harness-provider-refusal",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Report a refusal and keep queued work parked. The next turn includes accepted history and queued work without replaying the refused input.",
		surfaces: ["api"],
		requiredClauses: AGENT_HARNESSES,
		notApplicable:
			"Provider terminals become the same authenticated Session events for all clients.",
		boundary:
			"Workerd, real harness adapters, and separate Messages, Chat Completions, Responses, and BYOH endpoints. Verify public turns, outgoing history, and durable receipts for Checkfu-managed requests.",
	},
	{
		id: "deepseek-redirect",
		group: "harnesses",
		file: suite.harnesses,
		promise: "Refuse DeepSeek provider redirects without forwarding credentials",
		surfaces: ["api"],
		notApplicable:
			"The provider transport enforces redirect and credential custody before any client sees the result.",
		boundary: "authenticated HTTP; Workerd with separate scripted provider and redirect target",
	},
	{
		id: "custom-harness-reply-stops",
		feature: "session-runtime-context",
		group: "harnesses",
		file: suite.harnesses,
		requiredClauses: ["length", "refusal"],
		promise:
			"Preserve BYOH capped replies and refusals and process queued messages at the right time",
		surfaces: ["api"],
		boundary:
			"Public HTTP, Workerd and an authenticated BYOH endpoint holding a response open. Independently verify the exact terminal events and dispatches before and after the queued message can run.",
	},
	{
		id: "custom-harness-session",
		feature: "session-runtime-context",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Run a registered custom harness, retain the Agent pin and published history after interruption, and save exact workspace output bytes",
		surfaces: ["api"],
		boundary:
			"authenticated HTTP; real Alchemy Workers and Durable Objects, scripted versioned harness endpoint, workspace and R2",
	},
	{
		id: "custom-harness-tool-limit",
		group: "harnesses",
		file: suite.harnesses,
		promise: "Complete a custom harness reply after using the full Checkfu tool call budget",
		surfaces: ["api"],
		notApplicable: "Checkfu enforces the tool call budget inside the harness transport.",
		boundary:
			"Authenticated HTTP, Workerd, an authenticated harness endpoint and an independent MCP server. Verify all 64 external tool effects and the exact terminal Session reply.",
	},
	{
		id: "custom-managed-model-usage",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Record each managed dispatch at the custom Agent’s selected model and reject a model override",
		surfaces: ["api"],
		notApplicable: "Provider dispatch and the custom harness step protocol run on the server",
		boundary:
			"Authenticated HTTP, deployed Workers and Durable Objects under Workerd, and independent harness and provider endpoints. Verify the wire tool results, exact dispatches, pinned model, distinct receipts, and cost.",
	},
	{
		id: "custom-managed-model-crash",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Recover the existing managed receipt after a custom harness Worker crash without dispatching again",
		surfaces: ["api"],
		notApplicable: "This case restarts the server while a provider call is pending",
		boundary:
			"Authenticated HTTP and a hard same-stage Workerd restart while an independent provider holds the request. Check immutable receipt identity and a subsequent successful turn.",
	},
	{
		id: "harness-workspace-data",
		group: "harnesses",
		file: suite.harnesses,
		promise: "Append distinct documents across turns and replay a caller-supplied key",
		surfaces: ["api"],
		boundary:
			"authenticated HTTP, custom harness and workspace Durable Objects, and independent Artifact Data reads",
		notApplicable:
			"Workspace data tools run inside the Session harness and are verified through HTTP",
	},
	{
		id: "session-runtime-published-text",
		feature: "session-runtime-context",
		group: "harnesses",
		file: suite.harnesses,
		promise: "Preserve the exact published assistant text when reopening and changing harnesses",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, same-stage Workerd restart and an independent custom endpoint comparing the exact prior text and message roles after a runtime change.",
	},
	{
		id: "session-runtime-memory",
		feature: "session-runtime-context",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Read and update the same durable Checkfu Memory after switching a Session from DeepSeek to Codex",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, actual Durable Object and Codex app server runtimes with scripted model responses, and independent exact Memory reads before and after runtime selection.",
	},
	{
		id: "session-runtime-selection",
		feature: "session-runtime-context",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Select every runtime for one Session while preserving public system instructions, published conversation, Agent and Environment pins, and saved File bytes",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, production runtime adapters, Durable Objects and containers, instructions asserted in each adapter's system context, and independent saved File reads.",
	},
	...(["cli", "sdk", "yaml"] as const).map((surface): Journey => ({
		id: `session-runtime-selection-${surface}`,
		feature: "session-runtime-context",
		group: "clients",
		file: suite.clients,
		usesPackageCandidates: true,
		promise: "Select every runtime, refuse an incompatible model and retain the original context",
		surfaces: [surface],
		boundary: {
			cli: "Installed CLI flags over HTTP; repeated selection and independent persisted checks using the production domain with a bounded echo harness",
			sdk: "Installed SDK selection and error decoding against production HTTP/domain; independent Session, recorded events and original File reads",
			yaml: "YAML request input on the installed CLI over HTTP; independent persisted checks using the production domain with a bounded echo harness",
		}[surface],
	})),
	{
		id: "session-runtime-selection-mcp",
		feature: "session-runtime-context",
		group: "mcp",
		file: suite.mcp,
		promise:
			"Discover runtime selection over MCP, exercise every choice and refuse an incompatible model while retaining the original context",
		surfaces: ["mcp"],
		boundary:
			"Independent MCP SDK uses production tool discovery and HTTP/domain; independent reads confirm generations, pins, transcript and File bytes",
	},
	{
		id: "session-runtime-selection-ui",
		feature: "session-runtime-context",
		group: "browser",
		file: suite.runtimeBrowser,
		promise:
			"Use the dashboard to select every runtime, refuse an incompatible model and retain the existing transcript and file",
		surfaces: ["ui"],
		boundary:
			"Chrome, built dashboard and production HTTP/domain; bounded echo harness seeds the transcript and independent reads verify every saved selection",
	},
	{
		id: "managed-harness-tools",
		group: "harnesses",
		file: suite.harnesses,
		promise:
			"Resume a custom tool result and a denied approval across a restart for every alternate",
		surfaces: ["api"],
		notApplicable:
			"Alternate harness recovery is checked after a Worker restart. Tool results have separate journeys for each client.",
		boundary:
			"authenticated HTTP, production Session actions, real Workerd SQLite, and captured provider requests",
	},
	{
		id: "harness-rich-mcp-result",
		group: "harnesses",
		file: suite.harnesses,
		requiredClauses: AGENT_HARNESSES,
		promise: "Preserve MCP image bytes and structured results across managed harnesses",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, real MCP and harness Workers, provider requests with image input on Pi, Codex, Claude Code, OpenCode, Antigravity, and Grok Build, BYOH steps, published Session events, and exact downloaded output bytes",
		notApplicable: "Tool results run within the Session and are verified through HTTP",
	},
	{
		id: "alternate-approved-after-restart",
		group: "harnesses",
		file: suite.harnesses,
		promise: "Execute one approved Connection call on each harness after a same-stage restart",
		surfaces: ["api"],
		notApplicable: "The test restarts the Worker and counts the recovered server dispatch",
		boundary:
			"Authenticated HTTP, Durable Objects and native SDK containers. Wait for durable approval, restart, then verify the exact reply and public tool result against one independently counted Connection effect per harness.",
	},
	{
		id: "credentialed-approval-restart",
		group: "harnesses",
		file: suite.harnesses,
		requiredClauses: AGENT_HARNESSES,
		promise:
			"Resume a parked tool approval only through its held credential after a Worker restart",
		surfaces: ["api"],
		notApplicable: "The test restarts the Worker and checks dispatch at the upstream boundary.",
		boundary:
			"Authenticated HTTP, production Workers and durable storage, including host dispatch for custom harnesses. Independent upstream counts prove one effect on duplicate approval replay and no revoked credential traffic.",
	},
	{
		id: "approval-authorization-replacement",
		group: "harnesses",
		file: suite.harnesses,
		promise: "Refuse a parked approval after replacing the bound authorization",
		surfaces: ["api"],
		notApplicable: "The test restarts the Worker and checks dispatch at the upstream boundary.",
		boundary:
			"Authenticated HTTP, real Workerd and container runtimes, durable storage, and an independent MCP server. Across all eight harnesses, replacing the token while approvals are parked sends zero stale calls and one call per fresh approval after restart.",
	},
	{
		id: "bounded-connector-search",
		feature: "external-mcp-tools",
		group: "harnesses",
		file: suite.harnesses,
		requiredClauses: ["pi", "deepseek"],
		promise: "Search tools when a connector is empty or cannot be listed",
		surfaces: ["api"],
		boundary:
			"Default and alternate native Sessions, a scripted model provider, and real MCP listing with synthetic Vault credentials. The provider receives the exact callable name and a bounded summary alongside empty and unavailable status. Search remains offered when no catalog loads, with zero upstream tool invocations.",
	},
	{
		id: "exact-connector-schemas",
		feature: "external-mcp-tools",
		group: "harnesses",
		file: suite.harnesses,
		requiredClauses: ["pi", "deepseek"],
		promise: "Inspect an exact schema and approve the corresponding connector tool after a restart",
		surfaces: ["api"],
		boundary:
			"Authenticated HTTP, Workerd, durable Session storage, and two paginated MCP endpoints authenticated with synthetic Vault credentials. Capture the bounded initial model declarations and the exact schema response. Observe zero dispatches during discovery and one approved call on the selected account after restart and approval replay.",
	},
	{
		id: "unconfirmed-mcp-outcomes",
		feature: "external-mcp-tools",
		group: "harnesses",
		file: suite.harnesses,
		usesPackageCandidates: true,
		promise: "Record one unconfirmed result after a provider write loses its reply",
		surfaces: ["api", "sdk", "cli"],
		boundary:
			"Production direct and Vault dispatch, a controlled MCP issue store, typed event reads and a same-stage Worker restart. Confirmation replay preserves one result and one write per call. An archived account causes a definitive refusal with no upstream request.",
	},
	{
		id: "deepseek-turn-executor",
		group: "provider-turns",
		file: suite.turnExecutors,
		requiredClauses: harnessContractClauses,
		promise:
			"Run the shared completion, recovery, scope, continuation and interruption contract for DeepSeek",
		surfaces: [],
		boundary:
			"test-only facade to the production executor bindings and Durable Objects; scripted provider",
	},
	{
		id: "opencode-receipt-alarm",
		group: "provider-turns",
		file: suite.turnExecutors,
		expectedCases: 5,
		promise:
			"Recover the exact OpenCode receipt despite a failed alarm or continuing catalog outage, and service idle close with an empty receipt journal",
		surfaces: [],
		boundary:
			"real Workerd SQLite and pinned Agents Lifecycle, real OpenCode driver and cancellation fence, scripted model ledger",
	},
	{
		id: "opencode-turn-executor",
		group: "provider-turns",
		file: suite.turnExecutors,
		requiredClauses: harnessContractClauses,
		promise:
			"Run the shared completion, recovery, scope, continuation and interruption contract for OpenCode",
		surfaces: [],
		boundary:
			"test-only facade to the production executor bindings and Durable Objects; scripted provider",
	},
	{
		id: "custom-turn-executor",
		group: "provider-turns",
		file: suite.turnExecutors,
		requiredClauses: harnessContractClauses,
		promise:
			"Run the shared completion, recovery, scope, continuation and interruption contract for custom harness",
		surfaces: [],
		boundary:
			"test-only facade to the production executor bindings and Durable Objects; scripted provider",
	},
	...(
		[
			{ harness: "codex", label: "Codex", providerProtocol: "Responses" },
			{ harness: "claude-code", label: "Claude Code", providerProtocol: "Messages" },
			{ harness: "antigravity", label: "Antigravity", providerProtocol: "Chat Completions" },
			{ harness: "grok-build", label: "Grok Build", providerProtocol: "Chat Completions" },
		] as const
	).map(({ harness, label, providerProtocol }): Journey => ({
		id: `${harness}-turn-executor`,
		group: "provider-turns",
		file: suite.turnExecutors,
		requiredClauses: harnessContractClauses,
		promise: `Run the shared completion, recovery, scope, continuation and interruption contract for ${label}`,
		surfaces: [],
		boundary: `test-only facade to production executor bindings, Durable Objects, vendor containers and a scripted ${providerProtocol} provider`,
	})),
	{
		id: "turn-executor-pin-outage",
		group: "provider-turns",
		file: suite.turnExecutors,
		promise:
			"Fence an unsubmitted turn and recover a settled result when the harness pin cannot be read",
		surfaces: [],
		boundary:
			"test-only facade to the production executor bindings; both real runtime objects and scripted provider",
	},
	{
		id: "file-mount",
		feature: "file-mount",
		group: "machines",
		file: suite.machines,
		promise: features["file-mount"].promise,
		surfaces: ["api"],
		boundary: "authenticated HTTP; real Workers/storage/sandbox and model protocol fixture",
	},
	{
		id: "file-mount-ui",
		feature: "file-mount",
		group: "browser",
		file: suite.codingBrowser,
		promise: features["file-mount"].promise,
		surfaces: ["ui"],
		boundary:
			"Chrome uploads both source files, sets their mount paths and sends the task. The native Workspace file tool refuses the write. Linux checks the copies and independent HTTP checks the stored originals.",
	},
	...(["sdk", "cli", "yaml", "mcp"] as const).map((surface): Journey => ({
		id: `file-mount-${surface}`,
		feature: "file-mount",
		usesPackageCandidates: true,
		group: surface === "cli" || surface === "yaml" ? "coding-cli-yaml" : "coding-sdk-mcp",
		file: suite.codingClients,
		promise: features["file-mount"].promise,
		surfaces: [surface],
		boundary:
			surface === "mcp"
				? "An independent MCP client sets the mount paths and sends the task. The native Workspace file tool refuses the write and Linux checks the copies. HTTP handles binary upload and checks the stored originals."
				: surface === "yaml"
					? "YAML session and message bodies through the installed CLI set the mount paths and send the task. The native Workspace file tool refuses the write. Linux checks the copies and independent HTTP checks the stored originals."
					: "The installed client uploads the files, sets their mount paths and sends the task. The native Workspace file tool refuses the write. Linux checks the copies and independent HTTP checks the stored originals.",
	})),
	{
		id: "automation-session-inputs",
		feature: "automation-context-reuse",
		group: "api",
		file: suite.automationApi,
		promise: "Apply Automation resource and Vault settings to the Session opened for each run",
		surfaces: ["api"],
		boundary:
			"Production HTTP admission verifies a Memory Store, repository settings, a Vault credential binding and changed inputs on a later run",
	},
	{
		id: "mounted-admission-races",
		group: "api",
		file: suite.api,
		promise:
			"Refuse stale mount identities and inactive resources at admission commit while allowing a valid older pin",
		surfaces: ["api"],
		notApplicable:
			"The fixture retires resources after resolution and before the admission decision",
		boundary:
			"authenticated production HTTP/domain; lifecycle races in idle, start and queue modes; every file position at the supported cap; in-memory stores, not Worker/storage atomicity",
	},
	{
		id: "mixed-mount-capacity",
		group: "provider-turns",
		file: suite.mountedAdmission,
		promise: "Refuse retirement at every mixed mount position and admit the repaired request once",
		surfaces: ["api"],
		notApplicable: "The Workerd fixture retires each owner inside the server admission path",
		boundary:
			"Authenticated HTTP, Workerd Durable Objects and D1. Retire each file, artifact, skill and memory-store slot in a full mixed set. Files use identical bytes to check owner identity.",
	},
	{
		id: "artifact-mount",
		feature: "artifact-mount",
		group: "machines",
		file: suite.machines,
		promise: "Read a pinned artifact as files and refuse writes",
		surfaces: ["api"],
		boundary: "authenticated HTTP; real Workers/storage/sandbox and model protocol fixture",
	},
	{
		id: "skill-mount",
		feature: "skill-mount",
		group: "machines",
		file: suite.machines,
		promise: "Tell the agent about a mounted skill and read it with file tools",
		surfaces: ["api"],
		boundary: "authenticated HTTP; real Workers/storage/sandbox and model protocol fixture",
	},
	...(["artifact-mount", "skill-mount"] as const).flatMap((feature): ReadonlyArray<Journey> =>
		(["api", "ui", "sdk", "cli", "yaml", "mcp"] as const).map((surface): Journey => ({
			id: `${feature}-${surface}`,
			feature,
			group:
				surface === "ui"
					? "browser"
					: surface === "cli" || surface === "yaml"
						? "coding-cli-yaml"
						: "coding-sdk-mcp",
			file: surface === "ui" ? suite.codingBrowser : suite.codingClients,
			...(surface !== "ui" && surface !== "api" ? { usesPackageCandidates: true as const } : {}),
			promise: features[feature].promise,
			surfaces: [surface],
			boundary:
				"Public session inputs and task in the named surface against real Workers. The agent reads explicitly pinned and current versions, both writes are refused, and HTTP independently verifies the original bytes.",
		})),
	),

	{
		id: "output-bytes",
		feature: "output-history",
		group: "machines",
		file: suite.machines,
		promise: "Download exactly the bytes the agent wrote to its outputs directory",
		surfaces: ["api"],
		boundary: "authenticated HTTP; real Workers/storage/sandbox and model protocol fixture",
	},
	{
		id: "output-history-api",
		feature: "output-history",
		group: "api",
		file: suite.outputs,
		promise:
			"Page through captures without losing original file identities, bytes or deletion state",
		surfaces: ["api"],
		boundary:
			"production HTTP/domain with bounded model protocol and workspace fixtures; not native Worker persistence",
	},
	{
		id: "output-history-ui",
		feature: "output-history",
		group: "ui",
		file: suite.outputUi,
		promise: "Open output history on demand and reuse the original file from an older capture",
		surfaces: ["ui"],
		boundary:
			"Production output history mounted with BrowserHost and the dashboard fetch adapter; controlled HTTP pages",
	},
	{
		id: "output-history-worker",
		feature: "output-history",
		group: "machines",
		file: suite.machines,
		promise: "Retain every capture and its original bytes across output changes in a real session",
		surfaces: ["api"],
		boundary:
			"authenticated HTTP; real Alchemy Workers, Durable Objects, R2 and sandbox with a model protocol fixture",
	},
	{
		id: "output-history-clients",
		feature: "output-history",
		usesPackageCandidates: true,
		group: "project",
		file: suite.project,
		promise:
			"Inspect a completed session's saved capture through MCP and the installed SDK and CLI",
		surfaces: ["sdk", "cli", "mcp"],
		boundary:
			"installed CLI and SDK, independent MCP client and real Alchemy Workers; independent HTTP verifies saved bytes",
	},
	...(["sdk", "cli", "mcp"] as const).map((surface): Journey => ({
		id: `output-history-${surface}`,
		usesPackageCandidates: true,
		feature: "output-history",
		group: surface === "cli" ? "coding-cli-yaml" : "coding-sdk-mcp",
		file: suite.codingClients,
		promise:
			"Follow the capture cursor, retrieve the original files, and reread both pages after deleting only the earlier version",
		surfaces: [surface],
		boundary:
			surface === "mcp"
				? "MCP tool calls for cursor reads and deletion against native Workers; original and remaining file bytes read independently over HTTP"
				: "Installed npm client following a one-item cursor, rereading both captures and downloading surviving output after deletion; native Workers, R2 and Linux machine",
	})),
	{
		id: "output-preview-ui",
		group: "ui",
		file: suite.outputUi,
		promise: "Preview HTML output as literal source and close it without executing its markup",
		surfaces: ["ui"],
		notApplicable: "The dashboard renders and closes an in-page preview of a saved output",
		boundary:
			"Production output preview mounted with BrowserHost and the dashboard fetch adapter; controlled content bytes",
	},
	{
		id: "browser-output-history",
		feature: "output-history",
		group: "browser",
		file: suite.outputBrowser,
		promise:
			"Find an older Session output, download its original bytes, and reuse it in an Automation",
		surfaces: ["ui"],
		boundary:
			"Chrome follows the exact producing turn, reloads, and returns to the same filtered File. Its history keeps keyboard focus, capture pagination and native downloads. At phone width, a surviving older file opens an Automation draft from history. Independent SDK reads verify the exact task, file, run mount and original bytes.",
	},
	{
		id: "agent-mcp-tools",
		feature: "external-mcp-tools",
		group: "machines",
		file: suite.machines,
		promise:
			"Discover and call external MCP tools from scripts and directly without exposing credentials",
		surfaces: ["api"],
		boundary:
			"real Workers/sandbox; external MCP protocol servers; not the application's MCP interface",
	},
	{
		id: "agent-mcp-tools-ui",
		feature: "external-mcp-tools",
		group: "browser",
		file: suite.browserStaticMcp,
		promise: "Send a task that discovers and calls a connected tool and see its saved reply",
		surfaces: ["ui"],
		boundary:
			"Chrome composer and transcript, production dashboard Worker and native Session, independent HTTP event reads, and authenticated calls at a controlled MCP server",
	},
	{
		id: "agent-connection-handoff-ui",
		feature: "external-mcp-tools",
		group: "browser",
		file: suite.browserAgentConnectionHandoff,
		promise:
			"Connect from a draft or Vault, test a new or saved Agent with the chosen account, and reuse it in an Automation",
		surfaces: ["ui"],
		boundary:
			"Chrome uses synthetic OAuth and a stateful provider with native Dashboard, Vault, Session and Automation Workers. It distinguishes same-named accounts by Vault, previews only on request, and preserves the Agent draft during refresh. The Session form identifies the matching account and surfaces ambiguity. Independent reads verify the exact bindings, one approved write, and no writes after denial or unattended execution.",
	},
	{
		id: "browser-mcp-connector-presets",
		feature: "external-mcp-tools",
		group: "browser",
		file: suite.browserMcpConnectorPresets,
		expectedCases: 4,
		promise: "Set up every advertised MCP authorization mode and read through the chosen account",
		surfaces: ["ui"],
		boundary:
			"The catalog opens each real preset. Native Vault and Session Workers handle synthetic OAuth or bearer credentials. A fixture resolver preserves the preset resource URL and observes one tool read with the exact chosen account.",
	},
	{
		id: "agent-openapi-authoring-ui",
		group: "browser",
		file: suite.browserAgentOpenApi,
		notApplicable: "The OpenAPI preview and operation selector are dashboard authoring controls.",
		promise:
			"Review OpenAPI operations, scope a Session to the chosen account and retain the saved operation version",
		surfaces: ["ui", "api", "sdk"],
		boundary:
			"Chrome authors and reviews operations with native Dashboard, Vault and Session Workers. The SDK reads both Agent versions, and a stateful REST fixture counts scoped requests and confirms the only approved write. Denied, excluded, invalid, unattended and out-of-scope requests produce zero effects.",
	},
	{
		id: "agent-mcp-account-preview-ui",
		feature: "external-mcp-tools",
		group: "browser",
		file: suite.browserAgentMcpPreview,
		promise:
			"Inspect exact schemas for scoped and public tools, add a rule and use the resulting Agent version",
		surfaces: ["ui"],
		boundary:
			"Chrome Vault and Agent editor, native Dashboard and Vault Workers, observed scoped and anonymous MCP discovery with zero calls, saved policy readback and a seeded emulator issue",
	},
	{
		id: "browser-connection-preview-reauth",
		feature: "external-mcp-tools",
		group: "browser",
		file: suite.browserConnectionPreviewReauth,
		promise: "Renew dashboard sign-in and explicitly retry the chosen account's tool preview",
		surfaces: ["ui"],
		boundary:
			"Chrome uses the production Dashboard Worker and controlled owner RPC. Returning from a second-tab sign-in keeps the original Agent draft and sends no account request on focus. An explicit retry reads the chosen schema, refresh reads its catalog, and the SDK confirms the Agent edit.",
	},
	{
		id: "agent-mcp-tool-selection-ui",
		feature: "external-mcp-tools",
		group: "browser",
		file: suite.browserStaticMcp,
		promise: "Save an Agent version that exposes only selected MCP tools and use it in a Session",
		surfaces: ["ui"],
		boundary:
			"Chrome Agent editor and transcript, production API and native Session, persisted revision and tool outcomes, and observed calls at a credentialed MCP fixture",
	},
	{
		id: "unconfirmed-mcp-outcomes-ui",
		feature: "external-mcp-tools",
		group: "browser",
		file: suite.browserStaticMcp,
		promise: "See provider-state recovery guidance in a Run and its Session",
		surfaces: ["ui"],
		boundary:
			"Native Chrome, Dashboard and Session Workers, a manual Automation and a controlled MCP issue store. The provider applies one write and returns a correlated internal RPC error. A failed outcome read prompts a retry of the original turn's exact cursor without another provider write. The warning survives a successful follow-up and reopening the Run, and the Session transcript shows the same outcome.",
	},
	...(["sdk", "cli", "yaml", "mcp"] as const).map((surface): Journey => ({
		id: `agent-mcp-tools-${surface}`,
		feature: "external-mcp-tools",
		group: surface === "cli" || surface === "yaml" ? "coding-cli-yaml" : "coding-sdk-mcp",
		file: suite.codingClients,
		usesPackageCandidates: true,
		promise: "Discover and call a connected tool without returning its credential",
		surfaces: [surface],
		boundary:
			"Installed clients or an independent management MCP client, native Session execution, separate HTTP history reads, and a credentialed upstream protocol fixture",
	})),
	{
		id: "mcp-revocation",
		feature: "static-mcp-revocation",
		group: "machines",
		file: suite.machines,
		promise: "Stop sending a credential once its credential or vault is revoked",
		surfaces: ["api"],
		boundary: "real Workers/sandbox; independent upstream request/token counts",
	},
	{
		id: "static-mcp-revocation-ui",
		feature: "static-mcp-revocation",
		group: "browser",
		file: suite.browserStaticMcp,
		promise:
			"Archive a vault from the dashboard and see the next tool request refused in the same Session",
		surfaces: ["ui"],
		boundary:
			"Chrome, dashboard Worker, native Session runtime, separate HTTP state reads, and upstream request counts",
	},
	...(["sdk", "cli", "yaml", "mcp"] as const).map((surface): Journey => ({
		id: `static-mcp-revocation-${surface}`,
		feature: "static-mcp-revocation",
		group: surface === "cli" || surface === "yaml" ? "coding-cli-yaml" : "coding-sdk-mcp",
		file: suite.codingClients,
		usesPackageCandidates: true,
		promise: "Bind a static MCP credential, use it, and refuse the same tool after an archive",
		surfaces: [surface],
		boundary:
			surface === "yaml"
				? "Installed CLI submits the YAML session and both YAML prompts; CLI archive, native Workers, independent state reads and upstream request counts"
				: "Installed clients or an independent MCP client archive a vault or credential; native Workers, separate HTTP state reads and upstream request counts",
	})),
	{
		id: "file-domain-proof",
		group: "domain",
		file: suite.files,
		promise:
			"Prove file content immutability and output transition invariants with real-handler replay agreement",
		surfaces: [],
		boundary:
			"Alchemy/Z3: 18 required proved invariants; bounded liveness/exploration and replay are separate standings",
	},
	{
		id: "file-admission-guard",
		group: "domain",
		file: suite.mounts,
		promise: "Check mounted file admission against production keys and original content",
		surfaces: [],
		boundary:
			"Alchemy/Z3 with the production owner, size and digest schemas and constructed valid mount paths. File resource lists are bounded to two items.",
	},
	{
		id: "artifact-admission-guard",
		group: "domain",
		file: suite.mounts,
		promise: "Prove an admitted artifact or skill is active at its pinned version",
		surfaces: [],
		boundary:
			"Alchemy/Z3; shared production mount guard with one artifact/skill participant; full multi-participant admission is separate",
	},
	{
		id: "mixed-mount-owner-check",
		group: "domain",
		file: suite.mountDecision,
		promise: "At mixed mount capacity, check each owner before creating or starting a Session",
		surfaces: [],
		boundary:
			"Production admission decision and event recording at the supported limits in idle, started, and queued modes. Each File has a separate owner with identical bytes to challenge the identity check.",
	},
	{
		id: "memory-admission-guard",
		group: "domain",
		file: suite.mounts,
		promise: "Prove an admitted memory store is active",
		surfaces: [],
		boundary:
			"Alchemy/Z3; shared production mount guard with one memory-store participant; full multi-participant admission is separate",
	},
	{
		id: "mixed-mount-admission-guard",
		group: "domain",
		file: suite.mounts,
		promise:
			"Prove that every owner must satisfy admission when a file, artifact, skill and memory store are mounted together",
		surfaces: [],
		boundary:
			"Alchemy/Z3 proves the production keys and refusal guards on one of each mount type. The complete symbolic decision reaches the solver's path limit. Separate required cases exercise full capacity and the Session's commit.",
	},
]

export const groups = (group: Group) => {
	const { cwd, script } = groupRunners[group]
	const selected = journeys.filter((journey) => journey.group === group)
	const files = new Set(selected.map((journey) => journey.file))
	return {
		cwd,
		script,
		tagsFilter:
			group === "coding-sdk-mcp" || group === "coding-cli-yaml"
				? selected.map((journey) => journey.id).join(" || ")
				: "acceptance",
		files: [...files].map((file) => {
			if (!file.startsWith(`${cwd}/`)) {
				throw new Error(`Verification file ${file} is outside the runner directory ${cwd}`)
			}
			return file.slice(cwd.length + 1)
		}),
	}
}
export const groupNames = [...new Set(journeys.map(({ group }) => group))]

export const verificationTags = [
	{ name: "acceptance" },
	...journeys.map(({ id }) => ({ name: id })),
]

const Assertion = Schema.Struct({
	title: Schema.String,
	fullName: Schema.String,
	status: Schema.String,
	tags: Schema.Array(Schema.String),
	failureMessages: Schema.NullOr(Schema.Array(Schema.String)),
	meta: Schema.Record(Schema.String, Schema.Unknown),
})
export const RunnerReport = Schema.Struct({
	success: Schema.Boolean,
	testResults: Schema.Array(
		Schema.Struct({ name: Schema.String, assertionResults: Schema.Array(Assertion) }),
	),
})
export const Source = Schema.Struct({
	commit: Schema.String,
	fingerprint: Schema.String,
	dirty: Schema.Boolean,
})
export type Source = typeof Source.Type
export const browserBuildCommand = ["bun", "run", "--cwd", "apps/app", "build"] as const
export const Evidence = Schema.Struct({
	group: Schema.Literals(groupNames),
	source: Source,
	finishedSource: Source,
	startedAt: Schema.String,
	finishedAt: Schema.String,
	node: Schema.String,
	platform: Schema.String,
	command: Schema.Array(Schema.String),
	preparation: Schema.optionalKey(
		Schema.Struct({ command: Schema.Array(Schema.String), exitCode: Schema.Int }),
	),
	exitCode: Schema.Int,
	runner: Schema.NullOr(RunnerReport),
})
export type Evidence = typeof Evidence.Type

const sameSource = (left: Source, right: Source) =>
	left.commit === right.commit &&
	left.fingerprint === right.fingerprint &&
	left.dirty === right.dirty

const normalizedPath = (file: string) => file.replaceAll("\\", "/")

const expectedFile = (journey: Journey, run: Evidence | undefined): string | undefined => {
	const command = run?.command
	const cwd = normalizedPath(command?.[3] ?? "")
	const runner = groupRunners[journey.group]
	if (
		command?.[0] !== "bun" ||
		command[1] !== "run" ||
		command[2] !== "--cwd" ||
		command[4] !== runner.script ||
		!cwd.endsWith(`/${runner.cwd}`)
	) {
		return undefined
	}
	return `${cwd}/${journey.file.slice(runner.cwd.length + 1)}`
}

interface CheckedCandidate {
	readonly integrity: string
	readonly contract?: Awaited<ReturnType<typeof comparePackedContract>>
}

export const matrix = (
	source: Source,
	evidence: ReadonlyArray<Evidence>,
	candidate?: CheckedCandidate,
) => {
	const candidateIntegrity = candidate?.integrity
	const contract = candidate?.contract
	const cases = journeys.map((journey) => {
		const runs = evidence.filter((run) => run.group === journey.group)
		const run = runs[0]
		const current =
			runs.length === 1 &&
			run !== undefined &&
			sameSource(source, run.source) &&
			sameSource(source, run.finishedSource)
		const assertions = current
			? (run.runner?.testResults.flatMap((file) =>
					file.assertionResults
						.filter((test) => test.tags.includes(journey.id))
						.map((test) => ({ ...test, file: file.name })),
				) ?? [])
			: []
		const prepared =
			journey.group !== "browser" ||
			(run?.preparation?.exitCode === 0 &&
				JSON.stringify(run.preparation.command) === JSON.stringify(browserBuildCommand))

		const clauses = journey.requiredClauses
		const sizeMatches =
			journey.expectedCases !== undefined || clauses === undefined
				? assertions.length >= (journey.expectedCases ?? 1)
				: assertions.length === clauses.length
		const registered =
			assertions.length > 0 &&
			sizeMatches &&
			(clauses === undefined ||
				clauses.every(
					(clause) =>
						assertions.filter(({ meta }) => meta["contractClause"] === clause).length === 1,
				)) &&
			new Set(assertions.map(({ fullName }) => fullName)).size === assertions.length &&
			assertions.every(
				(assertion) =>
					assertion.tags.includes("acceptance") &&
					normalizedPath(assertion.file) === expectedFile(journey, run),
			)
		const installedCandidate =
			candidateIntegrity === undefined ||
			journey.usesPackageCandidates !== true ||
			assertions.every(({ meta }) => meta["candidateIntegrity"] === candidateIntegrity)
		const status = !registered
			? "unverified"
			: assertions.some(({ status }) => status === "failed")
				? "failed"
				: assertions.every(({ status }) => status === "passed") &&
					  prepared &&
					  installedCandidate &&
					  run?.exitCode === 0 &&
					  run.runner?.success === true
					? "passed"
					: "unverified"
		return {
			...journey,
			status,
			evidence: assertions,
			reason: !current
				? "Missing, duplicate or different-source execution"
				: !registered
					? "Required case missing, duplicated or in the wrong file"
					: !prepared
						? "Browser execution requires a successful build of the current dashboard"
						: !installedCandidate
							? "Installed package evidence does not match the qualified release record"
							: status === "unverified"
								? "Case skipped, incomplete or runner failed"
								: null,
		}
	})
	const cellGroups = new Map<string, typeof cases>()
	for (const row of cases) {
		if (row.surfaces.length === 0) {
			continue
		}
		const key = row.feature ?? row.id
		const rows = cellGroups.get(key) ?? []
		rows.push(row)
		cellGroups.set(key, rows)
	}
	const cells = [...cellGroups].map(([id, rows]) => {
		const first = rows[0]
		if (first === undefined) {
			throw new Error("A verification feature needs a journey")
		}
		const feature: Feature | undefined =
			first.feature === undefined ? undefined : features[first.feature]
		return {
			id,
			promise: feature?.promise ?? first.promise,
			boundary: rows.map((row) => `${row.id}: ${row.boundary}`).join("\n"),
			surfaces: Object.fromEntries(
				surfaces.map((surface): readonly [Surface, SurfaceCell] => {
					const owners = rows.filter((row) => row.surfaces.includes(surface))
					if (owners.length === 0) {
						const reason =
							feature === undefined ? first.notApplicable : feature.notApplicable?.[surface]
						return [
							surface,
							reason !== undefined
								? { status: "not applicable", reason }
								: {
										status: "unverified",
										reason: "No journey registered for this promise on this surface",
									},
						]
					}
					return [
						surface,
						{
							status: owners.some((row) => row.status === "failed")
								? "failed"
								: owners.every((row) => row.status === "passed")
									? "passed"
									: "unverified",
							cases: owners.map((row) => row.id),
						},
					]
				}),
			),
		}
	})
	const blockers = [
		...cases.flatMap((row) =>
			row.status !== "passed" ? [{ id: row.id, reason: row.reason ?? row.status }] : [],
		),
		...cells.flatMap((cell) =>
			Object.values(cell.surfaces).some(
				({ status }) => status === "unverified" || status === "failed",
			)
				? [{ id: cell.id, reason: "Required surface paths are unverified or failed" }]
				: [],
		),
		...(source.dirty ? [{ id: "dirty-source", reason: "Execution used uncommitted source" }] : []),
		...(candidateIntegrity === undefined
			? [{ id: "release-package-record", reason: "No qualified package record was verified" }]
			: []),
		...(candidate !== undefined && contract === undefined
			? [{ id: "release-public-contract", reason: "The protected public contract was not checked" }]
			: []),
		...(contract !== undefined && contract.differences.length > 0
			? [
					{
						id: "release-public-contract",
						reason: "The candidate differs from the protected public contract",
					},
				]
			: []),
	]
	return {
		source,
		candidateIntegrity,
		contract,
		scope:
			"Registered release-critical journeys, not an inventory of every public capability. Unregistered surface paths remain unverified.",
		cells,
		cases,
		blockers,
		releaseQualified: blockers.length === 0,
	}
}
