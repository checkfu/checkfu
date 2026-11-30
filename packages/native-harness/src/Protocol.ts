import * as Schema from "effect/Schema"

export const NATIVE_HARNESS_PORT = 8080
export const NATIVE_RELAY_ORIGIN = "http://checkfu-native.internal"
export const MAX_NATIVE_REQUEST_BYTES = 8 * 1024 * 1024

const NonEmpty = Schema.String.check(Schema.isMinLength(1))

export const NativeTool = Schema.Struct({
	name: NonEmpty,
	description: Schema.String,
	parameters: Schema.JsonObject,
})

const ToolIdentifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/u))
const ToolCallFields = {
	id: ToolIdentifier,
	name: ToolIdentifier,
	arguments: Schema.JsonObject.check(
		Schema.makeFilter((args) => JSON.stringify(args).length <= 16_384),
	),
}

export const NativeToolResult = Schema.Struct({
	...ToolCallFields,
	text: Schema.String,
	isError: Schema.Boolean,
})

const NativeStepFields = {
	turn: Schema.Int.check(Schema.isGreaterThan(0)),
	model: NonEmpty,
	instructions: Schema.String,
	input: Schema.String,
	relayToken: NonEmpty,
	history: Schema.Array(
		Schema.Struct({ role: Schema.Literals(["user", "assistant"]), text: Schema.String }),
	),
	tools: Schema.Array(NativeTool),
	results: Schema.Array(NativeToolResult),
}

export const NativeStepRequest = Schema.Union([
	Schema.Struct({ ...NativeStepFields, harness: Schema.Literal("codex") }),
	Schema.Struct({
		...NativeStepFields,
		harness: Schema.Literal("claude-code"),
		nativeSession: Schema.String.check(Schema.isUUID()),
	}),
])
export type NativeStepRequest = typeof NativeStepRequest.Type

export const NativeStepResult = Schema.Union([
	Schema.Struct({ type: Schema.Literal("reply"), text: Schema.String }),
	Schema.Struct({ type: Schema.Literal("tool_call"), ...ToolCallFields }),
])
export type NativeStepResult = typeof NativeStepResult.Type

export const NativeTranscriptKey = Schema.Struct({
	projectKey: NonEmpty,
	sessionId: Schema.String.check(Schema.isUUID()),
	subpath: Schema.optionalKey(NonEmpty),
})

export const NativeTranscriptAppend = Schema.Struct({
	key: NativeTranscriptKey,
	entries: Schema.Array(Schema.JsonObject),
})

export const NativeTranscriptLoad = Schema.NullOr(Schema.Array(Schema.JsonObject))

const toolAlias = (name: string, index: number) =>
	`cf${index}_${name.replaceAll(/[^A-Za-z0-9_-]/gu, "_").slice(0, 36)}`

export const nativeToolAliases = (tools: ReadonlyArray<typeof NativeTool.Type>) =>
	tools.map((tool, index) => ({ ...tool, alias: toolAlias(tool.name, index) }))
