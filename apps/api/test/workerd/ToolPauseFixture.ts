import type * as Schema from "effect/Schema"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, stripAnsi } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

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

export interface RecordedPauseCall {
	readonly step: number
	readonly input: string
	readonly tool_results: ReadonlyArray<{
		readonly id: string
		readonly name: string
		readonly arguments: Schema.JsonObject
		readonly text: string
		readonly is_error: boolean
	}>
}

export const startToolPauseFixture = async (signal: AbortSignal, config?: string) => {
	const { setup, setupReply, preamble, result, reply, unavailable, call } = toolPauseExample
	const requestTool = Promise.withResolvers<void>()
	const finishReply = Promise.withResolvers<void>()
	const calls: Array<RecordedPauseCall> = []
	const openAI = await startFakeOpenAIResponsesServer((request) => {
		const input = request.lastUserText
		const toolOutput = request.toolOutputs[0]
		const step = toolOutput === undefined ? 1 : 2
		calls.push({
			step,
			input,
			tool_results:
				toolOutput === undefined ? [] : [{ ...call, text: toolOutput, is_error: false }],
		})
		if (input === setup) {
			return { kind: "reply", text: setupReply }
		}
		if (input === unavailable) {
			// A wait this long ends the turn at once: a shorter one is waited out for minutes.
			return { kind: "http_error", status: 500, message: "Unavailable", retryAfter: 3600 }
		}
		if (step === 1) {
			return {
				kind: "tool_call",
				callId: call.id,
				name: call.name,
				arguments: call.arguments,
				preamble: { text: preamble, release: requestTool.promise },
			}
		}
		if (toolOutput !== result) {
			return { kind: "http_error", status: 500, message: "Unexpected tool result" }
		}
		return {
			kind: "reply",
			text: reply,
			holdAfter: { splitAt: reply.length, release: finishReply.promise },
		}
	})
	let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
	const close = async () => {
		requestTool.resolve()
		finishReply.resolve()
		try {
			await worker?.stop()
		} finally {
			await openAI.close()
		}
	}
	try {
		const unusedProvider = "http://127.0.0.1:1"
		const launch = (config?: string, stage?: string) =>
			startAlchemyDev(openAI.baseUrl, unusedProvider, stage, {
				oauthProviderUrl: unusedProvider,
				signal,
				fixture: {
					config: config ?? "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
					stack: config === undefined ? "ProviderCredentialsFixture" : "MixedVersions",
					worker: "ApiWorker",
					harness: true,
				},
				waitForApply: config !== undefined,
			})
		worker = await launch(config)
		let { baseUrl, logs } = worker
		const helpers = piSessionHelpers({
			baseUrl: () => baseUrl,
			agentId: () => agent.id,
			environmentId: () => environment.id,
		})
		const agent = await helpers.createResource("/v1/agents", {
			name: "Reading list helper",
			model: TEST_MODEL,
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
			restart: async (nextConfig: string) => {
				if (!worker) {
					throw new Error("No peer to restart")
				}
				const { stage } = worker
				await worker.crash()
				worker = await launch(nextConfig, stage)
				baseUrl = worker.baseUrl
				logs = worker.logs
			},
			probeAddress: () =>
				stripAnsi(logs.join("")).match(/\[MixedProbe\] ready at (http:\/\/[^\s]+)/u)?.[1],
			baseUrl,
			mcpAddress: () =>
				stripAnsi(logs.join("")).match(/\[McpWorker\] ready at (http:\/\/[^\s]+)/u)?.[1],
			agentId: agent.id,
			environmentId: environment.id,
			calls,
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
