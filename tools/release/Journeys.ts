import { existsSync, readdirSync, readFileSync } from "node:fs"

export const journeyTags = [
	{ name: "acceptance" },
	{ name: "coding-sdk-mcp" },
	{ name: "coding-cli-yaml" },
]

export const clientGroup = (surface: string) =>
	surface === "cli" || surface === "yaml" ? "coding-cli-yaml" : "coding-sdk-mcp"

// A group without a filter runs every test in its files. A filter leaves some out, so a group has
// one only where another CI job runs the rest.
const workerd = (filter: string | undefined, files: ReadonlyArray<string>) => ({
	cwd: "apps/api",
	script: "test:workerd",
	filter,
	files: files.map((file) => `test/workerd/${file}.workerd.ts`),
})

const codingFiles = ["CodingClients", "ToolPauseClients", "ToolResultClients"]

const workerdGroups = {
	project: workerd("acceptance", [
		"InboundQueryChallenge",
		"InboundCustomChannel",
		"InboundSharedChannel",
		"InboundTeamsChannel",
		"InboundGoogleChatChannel",
		"InboundDiscordChannel",
		"InboundChannelConversations",
		"ConnectSignInServices",
		"MachineCredentialCalls",
		"MemoryStat",
		"PiSession",
	]),
	"workflow-tools": workerd(undefined, ["WorkflowTools"]),
	machines: workerd("acceptance", ["PiSessionMachines", "PiModelReceiptRecovery"]),
	"self-hosted": workerd(undefined, ["SelfHostedRunner"]),
	"harness-automations": workerd(undefined, [
		"HarnessAutomations",
		"RunBudget",
		"SessionAutomationFollowUps",
		"HarnessAutomationTriggers",
		"InboundIntegrations",
		"ConnectSignInDeadGrant",
		"ConnectSignInClientSecret",
		"OAuthCustody",
		"ApiRoles",
		"TurnBudget",
	]),
	"harness-recipes": workerd(undefined, [
		"HarnessAutomationRecipes",
		"ScheduleArming",
		"SessionAgentVersion",
		"StorageLimits",
		"WorkerRetirement",
		"InboundSlackChannel",
	]),
	"harness-connections": workerd(undefined, [
		"HarnessOpenApi",
		"CatalogOpenApiTools",
		"ConnectSignInSessions",
		"ConnectSignInChannels",
		"ConnectSignInChannelLinks",
		"InboundChannelRestart",
		"OverlappingTransactions",
		"SignInExpiry",
	]),
	"tool-contract": workerd(undefined, [
		"ToolContract",
		"SessionStreamApprovals",
		"SessionStreamKeys",
	]),
	"provider-turns": workerd(undefined, [
		"ProviderCredentials",
		"VaultKeyRotation",
		"TurnExecutor",
		"SessionAdmission",
		"RunSpendReport",
		"InboundRegistration",
	]),
	// The coding groups split the same files: one takes the tag and the other every test without it.
	"coding-sdk-mcp": workerd("!coding-cli-yaml", [...codingFiles, "ToolRecoveryClients"]),
	"coding-cli-yaml": workerd("coding-cli-yaml", codingFiles),
	"workflow-workerd": workerd(undefined, [
		"AutomationWorkflows",
		"CatalogPolling",
		"WorkflowJudgment",
		"WorkflowModel",
	]),
	"workflow-restarts": workerd(undefined, ["AutomationWorkflowRestarts", "KeyedRunRestart"]),
	"workflow-long-delay": workerd(undefined, ["AutomationLongDelay"]),
	// Kills, crashes and retries, each waiting on real alarms: the slowest files that had no group.
	"crash-recovery": workerd("acceptance", [
		"LifecycleKills",
		"MixedRunEnd",
		"MixedVersions",
		"OutboxCrash",
		"ScriptedRecoverySpend",
		"WebhookFanout",
	]),
	// Products built on the public SDK, run against the whole stack.
	examples: workerd(undefined, ["ExampleAssistant", "EvalGradingRestart", "SessionAlarmWakes"]),
	sandboxes: workerd(undefined, [
		"Sandboxes",
		"PlatformSandboxes",
		"SandboxMount",
		"EnvironmentLayers",
		"WorkspaceAgentMachine",
		"FileLifetime",
		"FileStream",
		"ReplacedMachineMemory",
	]),
} as const

// Every Workerd file outside a named group runs in workerd-rest, so a new file is never left out
// and never runs twice.
const workerdDirectory = new URL("../../apps/api/test/workerd/", import.meta.url)
const grouped = new Set<string>(Object.values(workerdGroups).flatMap((group) => group.files))
const workerdRest = (existsSync(workerdDirectory) ? readdirSync(workerdDirectory) : [])
	.filter((name) => name.endsWith(".workerd.ts"))
	.map((name) => name.slice(0, -".workerd.ts".length))
	.filter((name) => !grouped.has(`test/workerd/${name}.workerd.ts`))
	.toSorted()

// A browser file that starts the local stack needs Docker and the machine images. Those files run
// after merge in two legs: names starting browser-a or browser-c in browser, the others in
// browser-rest. Every other browser file runs in browser-dashboard, also on a pull request that
// changes the Dashboard.
const browserFirst = ["test/browser-a", "test/browser-c"]
const appTestDirectory = new URL("../../apps/app/test/", import.meta.url)
const browserFiles = (existsSync(appTestDirectory) ? readdirSync(appTestDirectory) : [])
	.filter((name) => name.startsWith("browser-") && name.endsWith(".test.ts"))
	.map((name) => `test/${name}`)
	.toSorted()
const browserStack = browserFiles.filter((file) =>
	readFileSync(new URL(`../${file}`, appTestDirectory), "utf8").includes("/WorkerdStack.ts"),
)
const isBrowserFirst = (file: string) => browserFirst.some((prefix) => file.startsWith(prefix))

export const groups = {
	clients: {
		cwd: "tools/release",
		script: "test:package",
		filter: undefined,
		files: ["Package.test.ts"],
	},
	ui: {
		cwd: "apps/app",
		script: "test",
		filter: "acceptance",
		files: [
			"oauth",
			"vaults",
			"mcp-connection",
			"user-journey",
			"session-usage",
			"session-diagnostics",
			"session-files",
		].map((name) => `test/${name}.test.ts`),
	},
	browser: {
		cwd: "apps/app",
		script: "test",
		filter: undefined,
		files: browserStack.filter(isBrowserFirst),
	},
	"browser-rest": {
		cwd: "apps/app",
		script: "test",
		filter: undefined,
		files: browserStack.filter((file) => !isBrowserFirst(file)),
	},
	"browser-dashboard": {
		cwd: "apps/app",
		script: "test",
		filter: undefined,
		files: browserFiles.filter((file) => !browserStack.includes(file)),
	},
	conformance: {
		cwd: "apps/api",
		script: "test",
		filter: "acceptance",
		files: ["test/Mcp.conformance.test.ts"],
	},
	mcp: {
		cwd: "apps/mcp",
		script: "test",
		filter: undefined,
		files: ["test/Mcp.interoperability.test.ts"],
	},
	api: {
		cwd: "apps/api",
		script: "test",
		filter: "acceptance",
		files: [
			"Api.webhooks",
			"Api.inboundWorkflow",
			"OAuthGrantStore",
			"OAuthCustody.qualification",
			"OAuthCredentials",
			"OAuthAuthorization",
			"OAuthAuthorizations",
			"OAuthOwner",
			"Api.model-usage",
			"Api.sessions",
			"ProviderCredentials",
			"Api.automations",
			"Api.mounted-admission",
			"Api.outputs",
			"Stack",
		].map((name) => `test/${name}.test.ts`),
	},
	...workerdGroups,
	"workerd-rest": workerd("acceptance", workerdRest),
} as const

export type Group = keyof typeof groups

export const usesMachineImages = (name: Group) =>
	groups[name].script === "test:workerd" || name === "browser" || name === "browser-rest"

export const groupNames = Object.keys(groups).filter((name): name is Group => name in groups)
