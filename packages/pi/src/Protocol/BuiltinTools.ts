import * as Schema from "effect/Schema"

export const BUILTIN_TOOL_NAMES = [
	"read",
	"ls",
	"find",
	"grep",
	"write",
	"edit",
	"delete",
	"bash",
	"process_start",
	"process_read",
	"process_write",
	"process_stop",
	"process_list",
	"process_watch",
	"copy_file",
	"save_artifact",
	"workspace_history",
	"workspace_diff",
	"workspace_restore",
	"send_channel_message",
	"codemode",
	"web_fetch",
	"web_extract",
	"web_search",
	"web_screenshot",
	"history_search",
	"history_read",
	"search_history",
	"read_history",
	"ask_user",
] as const
export type BuiltinToolName = (typeof BUILTIN_TOOL_NAMES)[number]
export const BuiltinToolName = Schema.Literals(BUILTIN_TOOL_NAMES)

const isBuiltinToolName = Schema.is(BuiltinToolName)

/** The `mcp_server_name` of a parked call that waits on a person to confirm a built-in tool. */
export const BUILTIN_TOOL_SERVER = "builtin"

export const BuiltinToolConfig = Schema.Struct({
	enabled: Schema.optionalKey(Schema.Boolean),
	policy: Schema.optionalKey(Schema.Literals(["always_allow", "always_ask"])),
})
export type BuiltinToolConfig = typeof BuiltinToolConfig.Type

/** When to begin starting a cold cloud machine. */
export const Prewarm = Schema.Literals(["never", "on_tool_call", "at_turn_start"])
export const BuiltinTools = Schema.Struct({
	prewarm: Schema.optionalKey(Prewarm),
	default: Schema.optionalKey(BuiltinToolConfig),
	tools: Schema.optionalKey(
		Schema.Record(Schema.String, BuiltinToolConfig).check(
			Schema.makeFilter((tools) => {
				const unknown = Object.keys(tools).filter((name) => !isBuiltinToolName(name))
				return unknown.length === 0
					? undefined
					: `Unknown built-in tools: ${unknown.join(", ")}. Known: ${BUILTIN_TOOL_NAMES.join(", ")}.`
			}),
		),
	),
})
export type BuiltinTools = typeof BuiltinTools.Type

export type BuiltinPermission = "allow" | "ask"

// It reaches people, so it asks unless a policy allows it.
const CHANNEL_MESSAGE_TOOL = "send_channel_message"

/**
 * Built-in tools that reach the internet, or wait on a person. They stay off unless the agent's toolset names them
 * with `enabled: true`; a `default_config` never turns them on.
 */
export const OPT_IN_BUILTIN_TOOLS: ReadonlyArray<BuiltinToolName> = [
	"history_search",
	"history_read",
	"web_fetch",
	"web_extract",
	"web_search",
	"web_screenshot",
	"ask_user",
]

export const builtinPermission = (
	config: BuiltinTools | undefined,
	name: string,
): BuiltinPermission | null => {
	if (!isBuiltinToolName(name)) {
		return "allow"
	}
	const named = config?.tools?.[name]
	const enabled = OPT_IN_BUILTIN_TOOLS.includes(name)
		? named?.enabled === true
		: (named?.enabled ?? config?.default?.enabled) !== false
	if (!enabled) {
		return null
	}
	const policy =
		named?.policy ??
		config?.default?.policy ??
		(name === CHANNEL_MESSAGE_TOOL ? "always_ask" : "always_allow")
	return policy === "always_ask" ? "ask" : "allow"
}

/** A speculative start is limited to command tools allowed without confirmation. */
export const canPrewarm = (config: BuiltinTools | undefined, command?: string): boolean => {
	const allowed = (name: string) => builtinPermission(config, name) === "allow"
	if (command === undefined) {
		return config?.prewarm === "at_turn_start" && (allowed("bash") || allowed("process_start"))
	}
	return (
		(command === "bash" || command === "process_start") &&
		(config?.prewarm ?? "on_tool_call") === "on_tool_call" &&
		allowed(command)
	)
}

/** The built-in tools a turn removes, except names an agent's own custom tool already uses. */
export const disabledBuiltinTools = (
	config: BuiltinTools | undefined,
	claimed: ReadonlyArray<string> = [],
): ReadonlyArray<BuiltinToolName> =>
	BUILTIN_TOOL_NAMES.filter(
		(name) => builtinPermission(config, name) === null && !claimed.includes(name),
	)

export const builtinToolOf = (
	config: BuiltinTools | undefined,
	name: string,
): { readonly server: string; readonly tool: string; readonly permission: "ask" } | undefined =>
	isBuiltinToolName(name) && builtinPermission(config, name) === "ask"
		? { server: BUILTIN_TOOL_SERVER, tool: name, permission: "ask" }
		: undefined

/**
 * The tool that hands the person in a chat conversation a link to connect an account. A turn
 * offers it only when its request sets `connectionRequests`.
 */
export const REQUEST_CONNECTION_TOOL = "request_connection"

/** What an API's tool result tells the model when the person has to connect `service` first. */
export const connectionNeeded = (service: string, ended: boolean): string =>
	`${
		ended
			? `The ${service} account connected for the person in this conversation no longer works.`
			: `The person in this conversation has not connected a ${service} account.`
	} Call ${REQUEST_CONNECTION_TOOL} with service "${service}" and give them the link it returns. Their next message can use the account.`
