import * as Schema from "effect/Schema"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import type { PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"
import { SESSION_OUTPUTS_PATH } from "../Workspace/SessionOutputs.ts"
import { failedHarnessTurn } from "./HarnessTurn.ts"

export const nativeHarness = (value: unknown): value is "codex" | "claude-code" =>
	value === "codex" || value === "claude-code"

export const NATIVE_OPENAI = "openai.checkfu.invalid"
export const NATIVE_ANTHROPIC = "anthropic.checkfu.invalid"

const nativeHome = "/workspace/.checkfu-native"

const systemPrompt = (request: PiTurnRequest) =>
	[
		request.system,
		request.systemContext,
		`Your working directory is /workspace. Save files to share under ${SESSION_OUTPUTS_PATH}.`,
	]
		.filter(Boolean)
		.join("\n\n")

export const nativeCommand = (request: PiTurnRequest, resume: string | undefined) => {
	const root = "/workspace"
	const prepare = [
		"sh",
		"-c",
		`set -e
if [ ! -d "$1/codex" ]; then
	mkdir -p "$1/codex" "$2"
	chown -hR node:node /workspace "$2"
fi
shift 2
exec runuser -u node --preserve-environment -- "$@"`,
		"native",
		nativeHome,
		SESSION_OUTPUTS_PATH,
	]
	if (request.harness === "codex") {
		return {
			command: [
				...prepare,
				"codex",
				"--sandbox",
				"danger-full-access",
				"--ask-for-approval",
				"never",
				"-c",
				'model_provider="checkfu"',
				"-c",
				'model_providers.checkfu.name="Checkfu"',
				"-c",
				`model_providers.checkfu.base_url="https://${NATIVE_OPENAI}/v1"`,
				"-c",
				'model_providers.checkfu.wire_api="responses"',
				"-c",
				'model_providers.checkfu.env_key="OPENAI_API_KEY"',
				"-c",
				`developer_instructions=${JSON.stringify(systemPrompt(request))}`,
				"exec",
				...(resume === undefined ? [] : ["resume", resume]),
				"--json",
				"--skip-git-repo-check",
				"--model",
				request.modelId,
				"-",
			],
			options: {
				cwd: root,
				env: {
					CODEX_HOME: `${nativeHome}/codex`,
					OPENAI_API_KEY: "checkfu-proxy",
					HOME: nativeHome,
				},
				stdin: new TextEncoder().encode(request.text),
			},
		}
	}
	return {
		command: [
			...prepare,
			"claude",
			"--print",
			"--verbose",
			"--output-format",
			"stream-json",
			"--permission-mode",
			"bypassPermissions",
			"--model",
			request.modelId,
			"--append-system-prompt",
			systemPrompt(request),
			...(resume === undefined ? [] : ["--resume", resume]),
		],
		options: {
			cwd: root,
			env: {
				ANTHROPIC_API_KEY: "checkfu-proxy",
				DISABLE_AUTOUPDATER: "1",
				// The guest sends a placeholder key to the intercepted HTTP endpoint. The Worker owns TLS upstream.
				ANTHROPIC_BASE_URL: `http://${NATIVE_ANTHROPIC}`,
				HOME: nativeHome,
			},
			stdin: new TextEncoder().encode(request.text),
		},
	}
}

const NativeId = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F-]{36}$/u))
const CodexThread = Schema.Struct({ type: Schema.Literal("thread.started"), thread_id: NativeId })
const CodexText = Schema.Struct({
	type: Schema.Literal("item.completed"),
	item: Schema.Struct({ type: Schema.Literal("agent_message"), text: Schema.String }),
})
const CodexUsage = Schema.Struct({
	type: Schema.Literal("turn.completed"),
	usage: Schema.Struct({
		input_tokens: Schema.Int,
		output_tokens: Schema.Int,
		cached_input_tokens: Schema.optionalKey(Schema.Int),
	}),
})
const ClaudeResult = Schema.Struct({
	type: Schema.Literal("result"),
	is_error: Schema.Boolean,
	result: Schema.optionalKey(Schema.String),
	session_id: NativeId,
	usage: Schema.Struct({
		input_tokens: Schema.Int,
		output_tokens: Schema.Int,
		cache_read_input_tokens: Schema.optionalKey(Schema.Int),
		cache_creation_input_tokens: Schema.optionalKey(Schema.Int),
	}),
})
const decodeOutput = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Union([CodexThread, CodexText, CodexUsage, ClaudeResult])),
)

interface NativeCliResult {
	readonly sessionId?: string
	readonly outcome: PiTurnOutcome
}

export const translateCliResult = (stdout: string, exitCode: number): NativeCliResult => {
	let sessionId: string | undefined
	let text: string | undefined
	let usage:
		| {
				readonly input_tokens: number
				readonly output_tokens: number
				readonly cache_read_input_tokens?: number
				readonly cache_creation_input_tokens?: number
		  }
		| undefined
	for (const line of stdout.split("\n")) {
		const parsed = decodeOutput(line)
		if (parsed._tag === "None") {
			continue
		}
		const event = parsed.value
		switch (event.type) {
			case "thread.started":
				sessionId = event.thread_id
				break
			case "item.completed":
				text = event.item.text
				break
			case "turn.completed": {
				const { cached_input_tokens, ...counters } = event.usage
				usage = {
					...counters,
					...(cached_input_tokens === undefined
						? {}
						: { cache_read_input_tokens: cached_input_tokens }),
				}
				break
			}
			case "result":
				sessionId = event.session_id
				if (!event.is_error) {
					text = event.result
					usage = event.usage
				}
				break
		}
	}
	const identity = sessionId === undefined ? {} : { sessionId }
	if (exitCode !== 0 || text === undefined || usage === undefined) {
		return {
			...identity,
			outcome: failedHarnessTurn(
				"native_harness_failed",
				"The harness exited before it returned a reply.",
			),
		}
	}
	const bounded = truncateText(text, MAX_MESSAGE_TEXT_LENGTH)
	return {
		...identity,
		outcome: {
			ok: true,
			reply: {
				...usage,
				thinking: null,
				text: bounded,
				...(bounded === text ? {} : { truncated: true as const }),
				stop_reason: { type: "end_turn" },
			},
		},
	}
}
