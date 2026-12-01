import { randomUUID } from "node:crypto"
import { setTimeout } from "node:timers/promises"
import { nativeToolAliases } from "./Protocol.ts"
import type { NativeStepRequest, NativeStepResult } from "./Protocol.ts"
import { openStepMcp } from "./StepMcp.ts"

type Step = Pick<NativeStepRequest, "instructions" | "input" | "history" | "tools" | "results">

interface EngineInput {
	readonly instructions: string
	readonly prompt: string
	readonly mcp: { readonly url: string; readonly token: string }
	readonly toolAliases: ReadonlySet<string>
	readonly signal: AbortSignal
}

export const runManagedStep = async (
	step: Step,
	signal: AbortSignal,
	run: (input: EngineInput) => Promise<string>,
): Promise<NativeStepResult> => {
	signal.throwIfAborted()
	const engine = new AbortController()
	const active = AbortSignal.any([engine.signal, signal])
	const token = randomUUID()
	const tools = nativeToolAliases(step.tools)
	const aliases = new Map(tools.map(({ alias, name }) => [alias, name]))
	const observed = Promise.withResolvers<NativeStepResult>()
	const mcp = await openStepMcp({
		token,
		tools: tools.map(({ alias, description, parameters, name }) => ({
			name: alias,
			description: `Checkfu tool ${name}. ${description}`,
			parameters,
		})),
		call: async (alias, arguments_, requested) => {
			const name = aliases.get(alias)
			active.throwIfAborted()
			if (name === undefined) {
				throw new Error("The engine called a tool outside the Checkfu catalog.")
			}
			observed.resolve({ type: "tool_call", id: randomUUID(), name, arguments: arguments_ })
			await setTimeout(120_000, undefined, { signal: AbortSignal.any([active, requested]) })
			throw new Error("The Checkfu tool was not settled.")
		},
	})
	const task = Promise.resolve().then(() =>
		run({
			instructions: step.instructions,
			prompt: JSON.stringify({
				history: step.history,
				task: step.input,
				tools: tools.map(({ name, alias, parameters }) => ({
					name,
					server: "checkfu",
					alias,
					parameters,
				})),
				completed_tool_calls: step.results.map(({ id, name, arguments: args, text, isError }) => ({
					id,
					name,
					arguments: args,
					result: text,
					is_error: isError,
				})),
			}),
			mcp: { url: mcp.url, token },
			toolAliases: new Set(aliases.keys()),
			signal: active,
		}),
	)
	try {
		const result = await Promise.race([
			observed.promise,
			task.then((text): NativeStepResult => ({ type: "reply", text })),
		])
		signal.throwIfAborted()
		return result
	} finally {
		engine.abort()
		await task.catch(() => undefined)
		await mcp.close()
	}
}
