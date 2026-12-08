import type { groupNames } from "./Journeys.ts"

type HarnessContractId =
	| "C1"
	| "C2"
	| "C3"
	| "C4"
	| "C5"
	| "C6"
	| "C7"
	| "C8"
	| "C9"
	| "C10"
	| "C11"
	| "C12"
	| "C13"
	| "C14"
	| "C15"
	| "C16"

type JourneyGroupName = (typeof groupNames)[number]

interface HarnessContractEntry {
	readonly id: HarnessContractId
	readonly title: string
	readonly groups: ReadonlyArray<JourneyGroupName>
	readonly files: ReadonlyArray<string>
}

export const HARNESS_CONTRACT_IDS: ReadonlyArray<HarnessContractId> = [
	"C1",
	"C2",
	"C3",
	"C4",
	"C5",
	"C6",
	"C7",
	"C8",
	"C9",
	"C10",
	"C11",
	"C12",
	"C13",
	"C14",
	"C15",
	"C16",
]

/**
 * Unified C1-C16 product contract matrix mapping every harness guarantee to its
 * executable verification groups and test suites in this repository.
 */
export const HARNESS_CONTRACT_MATRIX: ReadonlyArray<HarnessContractEntry> = [
	{
		id: "C1",
		title: "Durable session and turn replay across Durable Object restart",
		groups: ["tool-contract", "tool-contract-native-a", "tool-contract-native-b", "harnesses"],
		files: [
			"apps/api/test/workerd/ToolContract.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeA.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeB.workerd.ts",
			"apps/api/test/workerd/Harnesses.workerd.ts",
		],
	},
	{
		id: "C2",
		title: "Per-call model usage admission and settlement receipts",
		groups: ["machines", "provider-turns"],
		files: [
			"apps/api/test/workerd/PiModelReceiptRecovery.workerd.ts",
			"apps/api/test/workerd/TurnExecutor.workerd.ts",
		],
	},
	{
		id: "C3",
		title: "Session spend limit enforcement",
		groups: ["provider-turns"],
		files: [
			"apps/api/test/workerd/SessionAdmission.workerd.ts",
			"apps/api/test/workerd/TurnExecutor.workerd.ts",
		],
	},
	{
		id: "C4",
		title: "Provider credential custody and revocation",
		groups: ["provider-turns"],
		files: ["apps/api/test/workerd/ProviderCredentials.workerd.ts"],
	},
	{
		id: "C5",
		title: "Built-in workspace and file tool contract",
		groups: ["tool-contract", "tool-contract-native-a", "tool-contract-native-b", "project"],
		files: [
			"apps/api/test/workerd/ToolContract.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeA.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeB.workerd.ts",
			"apps/api/test/workerd/PiSession.workerd.ts",
		],
	},
	{
		id: "C6",
		title: "MCP and OpenAPI tool discovery, invocation, and bounds",
		groups: [
			"tool-contract",
			"tool-contract-native-a",
			"tool-contract-native-b",
			"harness-connections",
			"conformance",
		],
		files: [
			"apps/api/test/workerd/ToolContract.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeA.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeB.workerd.ts",
			"apps/api/test/workerd/HarnessOpenApi.workerd.ts",
			"apps/api/test/Mcp.conformance.test.ts",
		],
	},
	{
		id: "C7",
		title: "Durable unlimited tool approvals and custom tool result waits",
		groups: ["coding-sdk-mcp", "coding-cli-yaml"],
		files: [
			"apps/api/test/workerd/ToolPauseClients.workerd.ts",
			"apps/api/test/workerd/ToolResultClients.workerd.ts",
			"apps/api/test/workerd/ToolRecoveryClients.workerd.ts",
		],
	},
	{
		id: "C8",
		title: "Per-turn tool-call limit (64 exact / 65 fail-turn)",
		groups: ["tool-contract", "tool-contract-native-a", "tool-contract-native-b"],
		files: [
			"apps/api/test/workerd/ToolContract.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeA.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeB.workerd.ts",
		],
	},
	{
		id: "C9",
		title: "Multimodal user message and tool result image bounds",
		groups: ["harnesses", "tool-contract", "tool-contract-native-a", "tool-contract-native-b"],
		files: [
			"apps/api/test/workerd/Harnesses.workerd.ts",
			"apps/api/test/workerd/ToolContract.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeA.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeB.workerd.ts",
		],
	},
	{
		id: "C10",
		title: "Streaming previews and reasoning text capture",
		groups: ["harnesses", "provider-turns"],
		files: [
			"apps/api/test/workerd/Harnesses.workerd.ts",
			"apps/api/test/workerd/TurnExecutor.workerd.ts",
		],
	},
	{
		id: "C11",
		title: "Provider-side tool and search-fee metering",
		groups: ["machines", "provider-turns"],
		files: [
			"apps/api/test/workerd/PiModelReceiptRecovery.workerd.ts",
			"apps/api/test/workerd/ProviderCredentials.workerd.ts",
		],
	},
	{
		id: "C12",
		title: "Persistent workspace and /mnt/session/outputs survival",
		groups: ["machines", "sandboxes"],
		files: [
			"apps/api/test/workerd/PiSessionMachines.workerd.ts",
			"apps/api/test/workerd/SandboxMount.workerd.ts",
		],
	},
	{
		id: "C13",
		title: "Mounted Memory, Skills, Artifacts, Uploads, and Repositories",
		groups: ["project", "sandboxes"],
		files: [
			"apps/api/test/workerd/MemoryStat.workerd.ts",
			"apps/api/test/workerd/PiSession.workerd.ts",
			"apps/api/test/workerd/SandboxMount.workerd.ts",
		],
	},
	{
		id: "C14",
		title: "Unattended and automation execution policy",
		groups: ["harness-automations"],
		files: [
			"apps/api/test/workerd/HarnessAutomations.workerd.ts",
			"apps/api/test/workerd/SessionAutomationFollowUps.workerd.ts",
			"apps/api/test/workerd/HarnessAutomationTriggers.workerd.ts",
		],
	},
	{
		id: "C15",
		title: "Egress allowlist and limited networking enforcement",
		groups: ["sandboxes", "self-hosted"],
		files: [
			"apps/api/test/workerd/Sandboxes.workerd.ts",
			"apps/api/test/workerd/PlatformSandboxes.workerd.ts",
			"apps/api/test/workerd/SelfHostedRunner.workerd.ts",
		],
	},
	{
		id: "C16",
		title: "Cross-harness switching and replies_only isolation",
		groups: ["harnesses", "tool-contract", "tool-contract-native-a", "tool-contract-native-b"],
		files: [
			"apps/api/test/workerd/Harnesses.workerd.ts",
			"apps/api/test/workerd/ToolContract.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeA.workerd.ts",
			"apps/api/test/workerd/ToolContractNativeB.workerd.ts",
		],
	},
]
