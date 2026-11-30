import { query } from "@anthropic-ai/claude-agent-sdk"
import type {
	HookCallback,
	Options,
	SDKResultSuccess,
	SDKUserMessage,
	SessionStore,
} from "@anthropic-ai/claude-agent-sdk"
import * as Schema from "effect/Schema"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"

const claudeCodeVersion = "2.1.299"
const toolPrefix = "mcp__checkfu__"
const decodeToolArguments = Schema.decodeUnknownSync(Schema.JsonObject)

export interface ClaudeStepRequest {
	readonly cwd: string
	readonly model: string
	readonly instructions: string
	readonly sessionId: string
	readonly resume: boolean
	readonly input:
		| { readonly type: "prompt"; readonly text: string }
		| {
				readonly type: "tool_result"
				readonly id: string
				readonly alias: string
				readonly arguments: Schema.JsonObject
				readonly text: string
				readonly isError: boolean
		  }
	readonly relay: { readonly origin: string; readonly token: string }
	readonly toolAliases: ReadonlyMap<string, string>
	readonly transcript: SessionStore
	readonly signal: AbortSignal
}

interface ToolCall {
	readonly id: string
	readonly alias: string
	readonly arguments: Schema.JsonObject
}

export type ClaudeStepResult =
	| { readonly type: "reply"; readonly text: string }
	| {
			readonly type: "tool_call"
			readonly id: string
			readonly name: string
			readonly arguments: Schema.JsonObject
	  }

export const runClaudeStep = async (request: ClaudeStepRequest): Promise<ClaudeStepResult> => {
	const { cwd, model, instructions, sessionId, resume, relay, toolAliases, transcript, signal } =
		request
	signal.throwIfAborted()
	// A deferred resume has no new user message. Keep stdin open for the SDK
	// to answer hook requests while Claude restores the earlier turn.
	const finished = Promise.withResolvers<void>()
	const prompt =
		request.input.type === "prompt"
			? request.input.text
			: (async function* (): AsyncGenerator<SDKUserMessage> {
					await finished.promise
					yield* []
				})()
	if (request.input.type === "tool_result" && !resume) {
		throw new Error("A Claude tool result requires the original session.")
	}
	const configDir = await mkdtemp(join(tmpdir(), "checkfu-claude-"))
	const abortController = new AbortController()
	const abort = () => abortController.abort(signal.reason)
	signal.addEventListener("abort", abort, { once: true })
	let called: ToolCall | undefined
	let refused = false
	let replayed = false
	const beforeTool: HookCallback = async (input) => {
		if (input.hook_event_name !== "PreToolUse" || !input.tool_name.startsWith(toolPrefix)) {
			refused = true
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }
		}
		const call = {
			id: input.tool_use_id,
			alias: input.tool_name.slice(toolPrefix.length),
			arguments: decodeToolArguments(input.tool_input),
		}
		const supplied = request.input
		if (supplied.type === "tool_result" && call.id === supplied.id) {
			// Resume only the same deferred call. The relay returns its retained result.
			if (
				!replayed &&
				call.alias === supplied.alias &&
				isDeepStrictEqual(call.arguments, supplied.arguments)
			) {
				replayed = true
				return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
			}
			refused = true
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }
		}
		if (!toolAliases.has(call.alias) || called !== undefined) {
			refused = true
			return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" } }
		}
		called = call
		return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } }
	}
	try {
		signal.throwIfAborted()
		const options: Options = {
			abortController,
			cwd,
			...(resume ? { resume: sessionId } : { sessionId }),
			model,
			systemPrompt: instructions,
			settingSources: [],
			tools: [],
			// The hook and the relay retain authority over the call. Allow the SDK to
			// import Checkfu's answer without substituting its own permission prompt.
			allowedTools: [...toolAliases.keys()].map((alias) => `${toolPrefix}${alias}`),
			strictMcpConfig: true,
			permissionMode: "default",
			sessionStore: transcript,
			sessionStoreFlush: "eager",
			mcpServers:
				toolAliases.size === 0
					? {}
					: {
							checkfu: {
								type: "http",
								url: new URL("/mcp", relay.origin).href,
								headers: { Authorization: `Bearer ${relay.token}` },
								alwaysLoad: true,
							},
						},
			hooks: { PreToolUse: [{ hooks: [beforeTool] }] },
			env: {
				PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
				CLAUDE_CONFIG_DIR: configDir,
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
				ANTHROPIC_BASE_URL: relay.origin,
				ANTHROPIC_AUTH_TOKEN: relay.token,
			},
		}
		const execution = query({ prompt, options })
		let result: SDKResultSuccess | undefined
		try {
			for await (const message of execution) {
				if (message.type === "system" && message.subtype === "init") {
					if (
						message.session_id !== sessionId ||
						message.claude_code_version !== claudeCodeVersion ||
						message.model !== model
					) {
						throw new Error("Claude returned an unexpected session, model, or runtime version.")
					}
				}
				if (message.type === "system" && message.subtype === "mirror_error") {
					throw new Error("Claude could not persist its transcript.")
				}
				if (message.type === "result" && message.subtype === "success") {
					result = message
					finished.resolve()
				}
			}
		} finally {
			finished.resolve()
			execution.close()
		}
		signal.throwIfAborted()
		if (
			refused ||
			result === undefined ||
			result.is_error ||
			result.session_id !== sessionId ||
			(request.input.type === "tool_result" && !replayed)
		) {
			throw new Error("Claude did not complete the admitted step.")
		}
		if (result.stop_reason === "tool_deferred") {
			const deferred = result.deferred_tool_use
			const name = called === undefined ? undefined : toolAliases.get(called.alias)
			if (
				deferred === undefined ||
				called === undefined ||
				deferred.id !== called.id ||
				deferred.name !== `${toolPrefix}${called.alias}` ||
				name === undefined
			) {
				throw new Error("Claude did not retain the tool call that Checkfu admitted.")
			}
			return { type: "tool_call", id: called.id, name, arguments: called.arguments }
		}
		if (called !== undefined) {
			throw new Error("Claude continued without settling its tool call through Checkfu.")
		}
		return { type: "reply", text: result.result }
	} finally {
		signal.removeEventListener("abort", abort)
		await rm(configDir, { recursive: true, force: true })
	}
}
