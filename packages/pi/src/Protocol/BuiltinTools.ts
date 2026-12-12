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
	"copy_file",
	"save_artifact",
	"send_channel_message",
	"codemode",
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

export const BuiltinTools = Schema.Struct({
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

export const builtinPermission = (
	config: BuiltinTools | undefined,
	name: string,
): BuiltinPermission | null => {
	if (!isBuiltinToolName(name)) {
		return "allow"
	}
	const named = config?.tools?.[name]
	if ((named?.enabled ?? config?.default?.enabled) === false) {
		return null
	}
	const policy =
		named?.policy ??
		config?.default?.policy ??
		(name === CHANNEL_MESSAGE_TOOL ? "always_ask" : "always_allow")
	return policy === "always_ask" ? "ask" : "allow"
}

export const disabledBuiltinTools = (config: BuiltinTools): ReadonlyArray<BuiltinToolName> =>
	BUILTIN_TOOL_NAMES.filter((name) => builtinPermission(config, name) === null)

export const builtinToolOf = (
	config: BuiltinTools | undefined,
	name: string,
): { readonly server: string; readonly tool: string; readonly permission: "ask" } | undefined =>
	isBuiltinToolName(name) && builtinPermission(config, name) === "ask"
		? { server: BUILTIN_TOOL_SERVER, tool: name, permission: "ask" }
		: undefined
