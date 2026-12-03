import { piSessionHelpers } from "./PiSessionStack.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { startAlchemyDev, stripAnsi } from "./WorkerdStack.ts"

export const toolPauseExample = {
	setup: "Start a reading list for tomorrow.",
	setupReply: "The reading list is ready.",
	task: "Check whether River Maps is available.",
	preamble: "I’ll check the library catalog.",
	result: "River Maps is on shelf 7.",
	reply: "River Maps is available on shelf 7.",
	unavailable: "Check whether Field Notes is available.",
	call: { id: "catalog-request", name: "read_catalog", arguments: { title: "River Maps" } },
}

export const startToolPauseFixture = async (signal: AbortSignal) => {
	const { setup, setupReply, preamble, result, reply, unavailable, call } = toolPauseExample
	const requestTool = Promise.withResolvers<void>()
	const finishReply = Promise.withResolvers<void>()
	const harness = await startScriptedCustomHarnessServer(({ input, step, tool_results }) => {
		if (input === setup) {
			return { version: 1, type: "reply", text: setupReply }
		}
		if (input === unavailable) {
			return { version: 1, type: "error" }
		}
		return {
			frames: (async function* () {
				if (step === 1) {
					yield { version: 1, type: "text_delta", text: preamble } as const
					await requestTool.promise
					yield { version: 1, type: "tool_call", ...call } as const
					return
				}
				if (tool_results[0]?.text !== result) {
					yield { version: 1, type: "error" } as const
					return
				}
				yield { version: 1, type: "text_delta", text: reply } as const
				await finishReply.promise
				yield { version: 1, type: "reply", text: reply } as const
			})(),
		}
	})
	let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
	const close = async () => {
		requestTool.resolve()
		finishReply.resolve()
		try {
			await worker?.stop()
		} finally {
			await harness.close()
		}
	}
	try {
		const unusedProvider = "http://127.0.0.1:1"
		worker = await startAlchemyDev(unusedProvider, unusedProvider, undefined, {
			customHarness: harness.registration,
			oauthProviderUrl: unusedProvider,
			signal,
			fixture: {
				config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
				stack: "ProviderCredentialsFixture",
				worker: "ApiWorker",
				harness: true,
			},
		})
		const { baseUrl, logs } = worker
		const helpers = piSessionHelpers({
			baseUrl: () => baseUrl,
			agentId: () => agent.id,
			environmentId: () => environment.id,
		})
		const agent = await helpers.createResource("/v1/agents", {
			name: "Reading list helper",
			harness: "custom",
			model: "reading-list-v1",
			tools: [
				{
					type: "custom",
					name: call.name,
					description: "Find a title in the library catalog.",
					input_schema: { type: "object", properties: { title: { type: "string" } } },
				},
			],
		})
		const environment = await helpers.createResource("/v1/environments", { name: "Reading list" })
		return {
			baseUrl,
			mcpAddress: () =>
				stripAnsi(logs.join("")).match(/\[McpWorker\] ready at (http:\/\/[^\s]+)/u)?.[1],
			agentId: agent.id,
			environmentId: environment.id,
			calls: harness.calls,
			requestTool: requestTool.resolve,
			finishReply: finishReply.resolve,
			close,
			...helpers,
		}
	} catch (error) {
		await close()
		throw error
	}
}
