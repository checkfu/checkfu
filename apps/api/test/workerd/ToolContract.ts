import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"
import type { Step } from "./HarnessProductJourney.ts"

export type Route = "load" | "call" | "declared"
export type UnavailableNotice = "namespace" | "description" | "finder"

// Each shard is one CI leg; native harnesses are split so no leg runs much past 15 minutes.
export type ContractShard = "core" | "native-a" | "native-b"

export const harnessTable: Record<
	AgentHarness,
	{
		readonly shard: ContractShard
		readonly route: Route
		readonly unavailable: UnavailableNotice
		readonly argumentLimit?: number
		readonly convertsArguments?: true
	}
> = {
	pi: { shard: "core", route: "load", unavailable: "namespace", convertsArguments: true },
	opencode: { shard: "core", route: "call", unavailable: "description" },
	deepseek: { shard: "core", route: "call", unavailable: "description" },
	custom: { shard: "core", route: "call", unavailable: "description", argumentLimit: 16_384 },
	codex: { shard: "native-a", route: "call", unavailable: "description", argumentLimit: 16_384 },
	"claude-code": {
		shard: "native-a",
		route: "call",
		unavailable: "description",
		argumentLimit: 16_384,
	},
	antigravity: {
		shard: "native-b",
		route: "call",
		unavailable: "description",
		argumentLimit: 16_384,
	},
	"grok-build": {
		shard: "native-b",
		route: "declared",
		unavailable: "finder",
		argumentLimit: 16_384,
	},
}

// Native harnesses include their built-in workspace tools and preset prompt (~65-100 KiB),
// while inlining the 500-tool catalog exceeds 250 KiB.
export const MODEL_REQUEST_LIMIT = 128 * 1024
export const MANAGED_TOOL_CALL_LIMIT = 64
export const managedToolCallText = (call: number) => `managed-${String(call).padStart(2, "0")}`
export const managedToolDiscoveryTool = (harness: AgentHarness): "tool_search" | undefined =>
	harnessTable[harness].route === "load" ? "tool_search" : undefined
export const managedToolExpectedEchoCount = (harness: AgentHarness) =>
	MANAGED_TOOL_CALL_LIMIT - (managedToolDiscoveryTool(harness) === undefined ? 0 : 1)
export const managedToolExpectedModelRequests = (harness: AgentHarness) =>
	MANAGED_TOOL_CALL_LIMIT + 1 + (harnessTable[harness].route === "declared" ? 1 : 0)
export const managedCallFollowupPrompt = (harness: AgentHarness) =>
	`Tool contract managed-call-followup on ${harness}.`
export const managedCallFollowupReply = "The managed-call-followup contract held."
export const managedCallFollowupText = "after-limit"
export const HUGE_RESULT_BYTES = 4 * 1024 * 1024 + 1024
export const LONG_SCRIPT_LENGTH = 17_000
const longScript = `const pad = "${"x".repeat(LONG_SCRIPT_LENGTH)}"; return pad.length`

const textSchema = { type: "object", properties: { text: { type: "string" } }, required: ["text"] }
const tool = (name: string, description: string, inputSchema: unknown = textSchema) => ({
	name,
	description,
	inputSchema,
})

const nested = (depth: number): Schema.JsonObject =>
	depth === 0
		? { type: "string", description: "The innermost label of the filing." }
		: {
				type: "object",
				description: `Filing section at depth ${depth}.`,
				properties: { [`level_${depth}`]: nested(depth - 1) },
				required: [`level_${depth}`],
			}
const wideSchema = {
	type: "object",
	properties: {
		...Object.fromEntries(
			Array.from({ length: 60 }, (_, index) => [
				`field_${index}`,
				{
					type: "string",
					description: `Optional filing field ${index} that the contract never fills in.`,
				},
			]),
		),
		filing: nested(6),
	},
	required: ["filing"],
}
export const wideArgument = (depth = 6): Schema.Json =>
	depth === 0 ? "deep" : { [`level_${depth}`]: wideArgument(depth - 1) }
const wideInput = { filing: wideArgument(6) }

export const smallTools = ["lookup", "echo", "list_files", "status", "ping"].map((name) =>
	tool(name, `Contract tool ${name}.`),
)
export const largeTargets = {
	free: "contract_free_target",
	ask: "contract_ask_target",
	wide: "contract_wide_target",
} as const
export const largeTools = Array.from({ length: 500 }, (_, index) => {
	const name =
		index === 137
			? largeTargets.free
			: index === 311
				? largeTargets.ask
				: index === 449
					? largeTargets.wide
					: `inventory_${index}`
	return tool(
		name,
		`${name === largeTargets.free ? "Reconcile the quarterly ledger." : name === largeTargets.ask ? "Close the quarterly ledger." : name === largeTargets.wide ? "File the quarterly ledger." : "Report on a warehouse shelf."} ${"Inventory detail. ".repeat(16)}`,
		name === largeTargets.wide ? wideSchema : textSchema,
	)
})
export const askTools = [tool("confirm", "Confirm the order.")]
export const huge = [tool("huge", "Return the full table.")]
export const slow = [tool("slow", "Wait for the batch to finish.")]

export const serverName = (fixture: string) => `contract_${fixture}`
export const unavailableServers = [serverName("down"), serverName("signin")]
const mcp = (fixture: string, name: string) => `mcp__${serverName(fixture)}__${name}`

export type CaseName =
	| "small"
	| "large-free"
	| "large-ask"
	| "large-wide"
	| "large-request-size"
	| "ask-allow"
	| "ask-deny"
	| "ask-script"
	| "unavailable"
	| "huge"
	| "slow"
	| "slow-restart"
	| "invalid-arguments"
	| "large-no-codemode"
	| "long-script"
	| "result-limit"
	| "managed-call-exact"
	| "managed-call-limit"

export const promptOf = (name: CaseName, harness: AgentHarness) =>
	`Tool contract ${name} on ${harness}.`
export const replyOf = (name: CaseName) => `The ${name} contract held.`

const search = (query: string, expected: string): Step => ({
	name: "tool_search",
	input: { query },
	expected,
})
const script = (code: string, expected: string, isError?: true): Step => ({
	name: "codemode",
	input: { code },
	expected,
	...(isError ? { isError } : {}),
})
const reach = (
	harness: AgentHarness,
	fixture: string,
	name: string,
	input: Schema.JsonObject,
	expected: string,
	codemode = true,
): ReadonlyArray<Step> => {
	const exact = mcp(fixture, name)
	const route = harnessTable[harness].route
	if (route === "load") {
		return [search(name, exact), { name: exact, input, expected }]
	}
	if (route === "declared" || !codemode) {
		return [{ name: exact, input, expected }]
	}
	return [
		script(`return searchTools(${JSON.stringify(name)}).map((tool) => tool.name).join(" ")`, exact),
		script(`return await describeTool(${JSON.stringify(exact)})`, exact),
		{ name: "mcp__call_tool", input: { name: exact, arguments: input }, expected },
	]
}
const direct = (
	fixture: string,
	name: string,
	input: Schema.JsonObject,
	expected: string,
	isError?: true,
): Step => ({ name: mcp(fixture, name), input, expected, ...(isError ? { isError } : {}) })
const smallReach = (harness: AgentHarness, fixture: string, name: string): ReadonlyArray<Step> =>
	harnessTable[harness].route === "load" ? [search(name, mcp(fixture, name))] : []
const unavailableReach = (harness: AgentHarness): ReadonlyArray<Step> => {
	const notice = harnessTable[harness].unavailable
	if (notice === "namespace") {
		return unavailableServers.map((server) =>
			script(
				`return JSON.stringify(await describeNamespace(${JSON.stringify(server)}))`,
				"Its tools are not available",
			),
		)
	}
	return notice === "finder" ? [script(`return "found"`, "found")] : []
}

export const contractSteps = (
	harness: AgentHarness,
): ReadonlyArray<readonly [CaseName, ReadonlyArray<Step>]> => [
	[
		"small",
		[
			...smallReach(harness, "small", "lookup"),
			direct("small", "lookup", { text: "first" }, "echo:first"),
		],
	],
	["large-free", reach(harness, "large", largeTargets.free, { text: "ledger" }, "echo:ledger")],
	["large-ask", reach(harness, "large", largeTargets.ask, { text: "close" }, "echo:close")],
	["large-request-size", reach(harness, "large", largeTargets.free, { text: "size" }, "echo:size")],
	["large-wide", reach(harness, "large", largeTargets.wide, wideInput, "echo:")],
	[
		"ask-allow",
		[
			...smallReach(harness, "ask", "confirm"),
			direct("ask", "confirm", { text: "yes" }, "echo:yes"),
		],
	],
	[
		"ask-deny",
		[...smallReach(harness, "ask", "confirm"), direct("ask", "confirm", { text: "no" }, "", true)],
	],
	[
		"ask-script",
		[
			script(
				`try { await tools[${JSON.stringify(mcp("ask", "confirm"))}]({ text: "script" }); return "ran" } catch { return "refused" }`,
				"refused",
			),
		],
	],
	[
		"unavailable",
		[
			...unavailableReach(harness),
			...smallReach(harness, "small", "echo"),
			direct("small", "echo", { text: "still" }, "echo:still"),
		],
	],
	[
		"huge",
		[
			...smallReach(harness, "huge", "huge"),
			direct("huge", "huge", { text: "all" }, "more than the 4194304 bytes", true),
		],
	],
	[
		"slow",
		[...smallReach(harness, "slow", "slow"), direct("slow", "slow", { text: "wait" }, "", true)],
	],
	[
		"slow-restart",
		[
			...smallReach(harness, "slow", "slow"),
			direct("slow", "slow", { text: "restart" }, "The tool may have changed provider state", true),
		],
	],
	[
		"invalid-arguments",
		[
			...smallReach(harness, "small", "lookup"),
			harnessTable[harness].convertsArguments === true
				? direct("small", "lookup", { text: 5 }, "")
				: direct("small", "lookup", { text: 5 }, "", true),
		],
	],
	[
		"large-no-codemode",
		reach(harness, "large", largeTargets.free, { text: "plain" }, "echo:plain", false),
	],
	[
		"long-script",
		[
			harnessTable[harness].argumentLimit === undefined
				? script(longScript, String(LONG_SCRIPT_LENGTH))
				: script(longScript, `over ${harnessTable[harness].argumentLimit} characters`, true),
			...smallReach(harness, "small", "echo"),
			direct("small", "echo", { text: "after" }, "echo:after"),
		],
	],
	[
		"managed-call-exact",
		[
			...smallReach(harness, "small", "echo"),
			...Array.from({ length: managedToolExpectedEchoCount(harness) }, (_, index) => {
				const text = managedToolCallText(index + 1)
				return direct("small", "echo", { text }, `echo:${text}:`)
			}),
		],
	],
	[
		"managed-call-limit",
		[
			...smallReach(harness, "small", "echo"),
			...Array.from({ length: managedToolExpectedEchoCount(harness) + 1 }, (_, index) => {
				const text = managedToolCallText(index + 1)
				return direct("small", "echo", { text }, `echo:${text}:`)
			}),
		],
	],
	[
		"result-limit",
		[
			...smallReach(harness, "big", "huge"),
			direct("big", "huge", { text: "cut" }, "a large table"),
		],
	],
]

export const contractJourneys = (harnesses: ReadonlyArray<AgentHarness>) =>
	harnesses.flatMap((harness) => [
		...contractSteps(harness).map(
			([name, steps]) =>
				[
					promptOf(name, harness),
					{ steps, reply: replyOf(name), preloadEcho: false as const },
				] as const,
		),
		[
			managedCallFollowupPrompt(harness),
			{
				steps: [
					...smallReach(harness, "small", "lookup"),
					direct(
						"small",
						"lookup",
						{ text: managedCallFollowupText },
						`echo:${managedCallFollowupText}:`,
					),
				],
				reply: managedCallFollowupReply,
				preloadEcho: false as const,
				idPrefix: "toolu_followup_",
			},
		] as const,
	])
