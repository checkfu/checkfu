import assert from "node:assert/strict"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { mcpSamplePng } from "./FakeMcpServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import {
	decodeProductResults,
	isToolResult,
	modelToolName,
	readVendorRequest,
	vendorDiscovery,
} from "./HarnessProductMessages.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

const SECRET_ANTHROPIC_SIG = "sig_secret_do_not_leak"
const SECRET_OPENAI_ENC = "enc_secret_do_not_leak"
const MATRIX_REASONING = "Inspecting the attached matrix image carefully."
const MATRIX_IMAGE_TOOL = "request_matrix_image"

const pngImageBlock = {
	type: "image",
	source: { type: "base64", media_type: "image/png", data: mcpSamplePng },
} as const

const decodeImageBlock = Schema.decodeUnknownOption(
	Schema.Struct({
		type: Schema.Literal("image"),
		file_id: Schema.String,
		media_type: Schema.Literal("image/png"),
	}),
)

const isJsonObject = Schema.is(Schema.JsonObject)

const visionHarnesses = [
	{
		harness: "pi",
		model: "gpt-5.4",
		textOnlyModel: "openrouter/deepseek/deepseek-v3.2",
		transport: "openai",
	},
	{
		harness: "codex",
		model: "gpt-5.4",
		textOnlyModel: "openrouter/deepseek/deepseek-v3.2",
		transport: "openai",
	},
	{
		harness: "deepseek",
		model: "deepseek/deepseek-v4.1-flash",
		textOnlyModel: "deepseek-pro",
		transport: "messages",
	},
	{
		harness: "opencode",
		model: "anthropic/claude-sonnet-5-5",
		textOnlyModel: "openrouter/deepseek/deepseek-v3.2",
		transport: "messages",
	},
	{
		harness: "claude-code",
		model: "anthropic/claude-sonnet-4-6",
		textOnlyModel: "openrouter/deepseek/deepseek-v3.2",
		transport: "messages",
	},
	{
		harness: "antigravity",
		model: "openrouter/anthropic/claude-sonnet-5.5",
		textOnlyModel: "openrouter/deepseek/deepseek-v3.2",
		transport: "chat",
	},
	{
		harness: "grok-build",
		model: "openrouter/anthropic/claude-sonnet-5.5",
		textOnlyModel: "openrouter/deepseek/deepseek-v3.2",
		transport: "chat",
	},
] as const satisfies ReadonlyArray<{
	readonly harness: AgentHarness
	readonly model: string
	readonly textOnlyModel: string
	readonly transport: "openai" | "messages" | "chat"
}>

const firstImagePrompt = (harness: AgentHarness) => `Matrix user image turn 1 on ${harness}.`
const secondImagePrompt = (harness: AgentHarness) => `Matrix user image turn 2 on ${harness}.`
const reasoningTextPrompt = (harness: AgentHarness) => `Matrix reasoning text turn on ${harness}.`
const imageReply = (harness: AgentHarness) => `Matrix image verified on ${harness}.`
const toolImagePrompt = (harness: AgentHarness) => `Matrix custom tool image on ${harness}.`
const toolImageReply = (harness: AgentHarness) => `Matrix custom tool image received on ${harness}.`
const customTextPrompt = "Matrix BYOH effort and usage check."
const customTextReply = "Matrix BYOH effort and usage verified."
const customToolTextPrompt = "Matrix BYOH custom tool refusal check."
const customToolTextReply = "Matrix BYOH custom tool text accepted."

const containsBase64PngOrJpeg = (raw: string, harness: AgentHarness): boolean =>
	harness === "deepseek"
		? raw.includes('"media_type":"image/jpeg"') && /"data":"[A-Za-z0-9+/=]{16,}"/u.test(raw)
		: raw.includes(mcpSamplePng)

const findHarnessIn = (text: string): AgentHarness | undefined =>
	visionHarnesses.find(
		({ harness }) =>
			text.includes(firstImagePrompt(harness)) ||
			text.includes(secondImagePrompt(harness)) ||
			text.includes(reasoningTextPrompt(harness)) ||
			text.includes(toolImagePrompt(harness)),
	)?.harness

const openAIHasToolResult = (request: RecordedOpenAIRequest) =>
	Array.isArray(request.body["input"]) &&
	request.body["input"].some(
		(item) => isJsonObject(item) && item["type"] === "function_call_output",
	)

const findDeclaredOpenAITool = (request: RecordedOpenAIRequest, canonical: string) => {
	if (!Array.isArray(request.body["tools"])) {
		return undefined
	}
	for (const tool of request.body["tools"]) {
		if (!isJsonObject(tool) || typeof tool["name"] !== "string") {
			continue
		}
		if (tool["name"] === canonical || tool["name"].endsWith(`_${canonical}`)) {
			return tool["name"]
		}
	}
	return undefined
}

let openAI: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let provider: Awaited<ReturnType<typeof startScriptedMessagesServer>>
let custom: Awaited<ReturnType<typeof startScriptedCustomHarnessServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
const startedStages = new Set<string>()

const helpers = () =>
	piSessionHelpers({
		baseUrl: () => worker.baseUrl,
		agentId: () => "",
		environmentId: () => "",
	})

beforeAll(async () => {
	openAI = await startFakeOpenAIResponsesServer((request): FakeOpenAIAction => {
		const latest = request.lastUserText
		const rawInput = JSON.stringify(request.body["input"] ?? [])
		const matched = findHarnessIn(latest) ?? findHarnessIn(rawInput)
		if (matched === undefined) {
			return { kind: "reply", text: "Unexpected OpenAI request." }
		}
		if (latest.includes(toolImagePrompt(matched)) || rawInput.includes(toolImagePrompt(matched))) {
			if (openAIHasToolResult(request) || rawInput.includes(mcpSamplePng)) {
				return {
					kind: "reply",
					text: toolImageReply(matched),
					reasoning: MATRIX_REASONING,
					encryptedReasoning: SECRET_OPENAI_ENC,
				}
			}
			const toolName = findDeclaredOpenAITool(request, MATRIX_IMAGE_TOOL)
			return toolName === undefined
				? { kind: "reply", text: `Missing ${MATRIX_IMAGE_TOOL}` }
				: { kind: "tool_call", name: toolName, arguments: {}, callId: `call_matrix_${matched}` }
		}
		return {
			kind: "reply",
			text: imageReply(matched),
			reasoning: MATRIX_REASONING,
			encryptedReasoning: SECRET_OPENAI_ENC,
		}
	})

	provider = await startScriptedMessagesServer(({ body, model, path }) => {
		if (path?.endsWith("/chat/completions")) {
			const vendor = readVendorRequest(body)
			const task = vendor?.prompt.task ?? ""
			const matched = findHarnessIn(task)
			if (vendor === undefined || matched === undefined) {
				return { text: "Unexpected chat completions request." }
			}
			if (task === toolImagePrompt(matched)) {
				if (vendor.prompt.completed_tool_calls.length > 0 || vendor.liveById.size > 0) {
					return { text: toolImageReply(matched), reasoning: MATRIX_REASONING }
				}
				if (vendor.grok) {
					if (!vendor.discoveries.has(MATRIX_IMAGE_TOOL)) {
						return vendorDiscovery(MATRIX_IMAGE_TOOL)
					}
					return {
						tool: "CallMcpTool",
						id: `call_matrix_${matched}`,
						input: { server: "checkfu", toolName: MATRIX_IMAGE_TOOL, arguments: {} },
					}
				}
				return {
					tool: `mcp_checkfu_${MATRIX_IMAGE_TOOL}`,
					id: `call_matrix_${matched}`,
					input: {},
				}
			}
			return { text: imageReply(matched), reasoning: MATRIX_REASONING }
		}

		const decoded = decodeProductResults(body)
		let lastPrompt = ""
		for (let i = decoded.messages.length - 1; i >= 0; i -= 1) {
			const message = decoded.messages[i]
			if (message?.role !== "user") {
				continue
			}
			const raw = JSON.stringify(message.content)
			if (findHarnessIn(raw) !== undefined) {
				lastPrompt = raw
				break
			}
		}
		const matched = findHarnessIn(lastPrompt)
		if (matched === undefined) {
			return { text: "Unexpected messages request." }
		}
		if (lastPrompt.includes(toolImagePrompt(matched))) {
			const results = decoded.messages.flatMap(({ content }) =>
				typeof content === "string" ? [] : content.filter(isToolResult),
			)
			if (results.length > 0) {
				return {
					text: toolImageReply(matched),
					reasoning: MATRIX_REASONING,
					reasoningSignature: SECRET_ANTHROPIC_SIG,
				}
			}
			const toolName = modelToolName(body, MATRIX_IMAGE_TOOL, model === "claude-sonnet-4-6")
			return toolName === undefined
				? { text: `Missing ${MATRIX_IMAGE_TOOL}` }
				: { tool: toolName, id: `toolu_matrix_${matched}`, input: {} }
		}
		return {
			text: imageReply(matched),
			reasoning: MATRIX_REASONING,
			reasoningSignature: SECRET_ANTHROPIC_SIG,
		}
	})

	custom = await startScriptedCustomHarnessServer((request) => {
		if (request.input === customTextPrompt) {
			return {
				version: 1,
				type: "reply",
				text: customTextReply,
				usage: { input_tokens: 41, output_tokens: 13 },
			}
		}
		if (request.input === customToolTextPrompt) {
			if (request.tool_results.length > 0) {
				return { version: 1, type: "reply", text: customToolTextReply }
			}
			return {
				version: 1,
				type: "tool_call",
				id: "call_byoh_matrix_image",
				name: MATRIX_IMAGE_TOOL,
				arguments: {},
			}
		}
		return undefined
	})

	worker = await startAlchemyDev(openAI.baseUrl, openAI.baseUrl, undefined, {
		anthropicBaseUrl: provider.baseUrl,
		deepSeekBaseUrl: provider.baseUrl,
		openRouterBaseUrl: provider.baseUrl,
		customHarness: custom.registration,
	})
	startedStages.add(worker.stage)
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
		await removeCrashedRuntimes(startedStages)
	} finally {
		await Promise.all([openAI?.close(), provider?.close(), custom?.close()])
	}
}, 120_000)

describe("8-engine image and reasoning parity matrix (#2112)", () => {
	for (const { harness, model, textOnlyModel, transport } of visionHarnesses) {
		it(
			`verifies user images, resumed file_id, effort, reasoning without signatures, and text-only refusal on ${harness}`,
			{ tags: ["acceptance"], timeout: 180_000 },
			async () => {
				const { apiFetch, createResource, fileBytes, listAllEvents, waitForSession } = helpers()
				const agent = await createResource("/v1/agents", {
					name: `Matrix images ${harness}`,
					harness,
					model: { id: model, effort: "high" },
				})
				const environment = await createResource("/v1/environments", {
					name: `Matrix images ${harness}`,
				})
				const openAIStart = openAI.requests.length
				const providerStart = provider.calls.length
				const turn1Prompt = firstImagePrompt(harness)
				const turn2Prompt = secondImagePrompt(harness)

				if (harness === "grok-build") {
					// Pinned grok ACP binary (sha256-6537ae27) drops ACP user image blocks before sending
					// /chat/completions; verify NativeRelay fails closed with native_harness_image_rejected
					// (never silently dropping user images) AND verify effort + reasoning + text-only 400.
					const textPrompt = reasoningTextPrompt(harness)
					const textSession = await createResource("/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [userMessage(textPrompt)],
					})
					await waitForSession(
						textSession.id,
						(state) => state.status === "idle" && state.turn === 1,
						90_000,
					)
					const textEvents = await listAllEvents(textSession.id)
					const serializedText = JSON.stringify(textEvents)
					expect(
						textEvents.filter(({ type }) => type === "session.error"),
						serializedText,
					).toEqual([])
					expect(
						textEvents.filter(({ type }) => type === "agent.thinking"),
						serializedText,
					).toHaveLength(1)
					expect(serializedText).not.toContain(SECRET_ANTHROPIC_SIG)
					expect(serializedText).not.toContain(SECRET_OPENAI_ENC)
					expect(
						textEvents.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text,
					).toBe(imageReply(harness))
					const textCall = provider.calls
						.slice(providerStart)
						.findLast(
							({ path, body }) =>
								path?.endsWith("/chat/completions") &&
								readVendorRequest(body)?.prompt.task === textPrompt,
						)
					assert.ok(textCall, "Expected chat completions request for grok-build reasoning turn")
					expect(JSON.parse(textCall.body)).toMatchObject({ reasoning: { effort: "high" } })

					const imgSession = await createResource("/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [
							{
								type: "user.message",
								content: [{ type: "text", text: turn1Prompt }, pngImageBlock],
							},
						],
					})
					await waitForSession(
						imgSession.id,
						(state) => state.status === "idle" && state.turn === 1,
						90_000,
					)
					const imgEvents = await listAllEvents(imgSession.id)
					const imgErrors = imgEvents.filter(({ type }) => type === "session.error")
					expect(imgErrors, JSON.stringify(imgEvents)).toMatchObject([
						{ error: { type: "native_harness_image_rejected" } },
					])
				} else {
					const session = await createResource("/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
						initial_events: [
							{
								type: "user.message",
								content: [{ type: "text", text: turn1Prompt }, pngImageBlock],
							},
						],
					})

					const verifyTurn = async (turn: number, prompt: string) => {
						await waitForSession(
							session.id,
							(state) => state.status === "idle" && state.turn === turn,
							90_000,
						)
						const events = await listAllEvents(session.id)
						const serializedEvents = JSON.stringify(events)
						expect(
							events.filter(({ type }) => type === "session.error"),
							serializedEvents,
						).toEqual([])
						expect(
							events.filter(({ type }) => type === "agent.thinking"),
							serializedEvents,
						).toHaveLength(turn)
						expect(serializedEvents).not.toContain(SECRET_ANTHROPIC_SIG)
						expect(serializedEvents).not.toContain(SECRET_OPENAI_ENC)
						expect(
							events
								.filter(({ type }) => type === "agent.message")
								.flatMap((event) => event.content?.map(({ text }) => text) ?? []),
							serializedEvents,
						).toEqual(Array.from({ length: turn }, () => imageReply(harness)))

						if (transport === "openai") {
							const request = openAI.requests
								.slice(openAIStart)
								.findLast(({ lastUserText }) => lastUserText.includes(prompt))
							assert.ok(request, `Expected OpenAI request for ${harness} turn ${turn}`)
							const raw = JSON.stringify(request.body)
							expect(containsBase64PngOrJpeg(raw, harness), raw).toBe(true)
							expect(request.body["reasoning"]).toMatchObject({ effort: "high" })
						} else if (transport === "chat") {
							const call = provider.calls
								.slice(providerStart)
								.findLast(
									({ path, body }) =>
										path?.endsWith("/chat/completions") &&
										readVendorRequest(body)?.prompt.task === prompt,
								)
							assert.ok(call, `Expected chat completions request for ${harness} turn ${turn}`)
							expect(containsBase64PngOrJpeg(call.body, harness), call.body).toBe(true)
							expect(JSON.parse(call.body)).toMatchObject({ reasoning: { effort: "high" } })
						} else {
							const call = provider.calls
								.slice(providerStart)
								.findLast(({ path, body }) => path === "/v1/messages" && body.includes(prompt))
							assert.ok(call, `Expected /v1/messages request for ${harness} turn ${turn}`)
							expect(containsBase64PngOrJpeg(call.body, harness), call.body).toBe(true)
							if (harness === "deepseek") {
								expect(JSON.parse(call.body)).toMatchObject({ output_config: { effort: "high" } })
							}
						}
						return events
					}

					const turn1Events = await verifyTurn(1, turn1Prompt)
					const firstUser = turn1Events.find(({ type }) => type === "user.message")
					const savedImage = firstUser?.content
						?.map((block) => decodeImageBlock(block))
						.find((item) => item._tag === "Some")
					assert.ok(savedImage, `Expected saved file_id for ${harness}`)
					expect(await fileBytes(savedImage.value.file_id)).toEqual(
						Buffer.from(mcpSamplePng, "base64"),
					)

					const sentTurn2 = await apiFetch(`/v1/sessions/${session.id}/events`, {
						method: "POST",
						body: {
							events: [
								{
									type: "user.message",
									content: [
										{ type: "text", text: turn2Prompt },
										{ type: "image", source: { type: "file", file_id: savedImage.value.file_id } },
									],
								},
							],
						},
					})
					expect(sentTurn2.status, await sentTurn2.text()).toBe(200)
					await verifyTurn(2, turn2Prompt)
				}

				const openAIBeforeRefusal = openAI.requests.length
				const providerBeforeRefusal = provider.calls.length
				const textOnlyAgent = await createResource("/v1/agents", {
					name: `Matrix text-only ${harness}`,
					harness,
					model: textOnlyModel,
				})
				const rejected = await apiFetch("/v1/sessions", {
					method: "POST",
					body: {
						agent: textOnlyAgent.id,
						environment_id: environment.id,
						initial_events: [
							{
								type: "user.message",
								content: [{ type: "text", text: "Refuse text-only image." }, pngImageBlock],
							},
						],
					},
				})
				expect(rejected.status).toBe(400)
				expect(await rejected.text()).toContain("does not accept images")
				expect(openAI.requests).toHaveLength(openAIBeforeRefusal)
				expect(provider.calls).toHaveLength(providerBeforeRefusal)
			},
		)

		it(
			`delivers owner custom_tool_result image once and rejects duplicate 409 on ${harness}`,
			{ tags: ["acceptance"], timeout: 180_000 },
			async () => {
				const { apiFetch, createResource, fileBytes, listAllEvents } = helpers()
				const agent = await createResource("/v1/agents", {
					name: `Matrix tool image ${harness}`,
					harness,
					model,
					tools: [
						{
							type: "custom",
							name: MATRIX_IMAGE_TOOL,
							description: "Request an owner-supplied reference PNG.",
							input_schema: { type: "object", properties: {}, additionalProperties: false },
						},
					],
				})
				const environment = await createResource("/v1/environments", {
					name: `Matrix tool image ${harness}`,
				})
				const openAIStart = openAI.requests.length
				const providerStart = provider.calls.length
				const session = await createResource("/v1/sessions", {
					agent: agent.id,
					environment_id: environment.id,
				})
				const eventsPath = `/v1/sessions/${session.id}/events`
				const prompt = toolImagePrompt(harness)
				const sent = await apiFetch(eventsPath, {
					method: "POST",
					body: { events: [userMessage(prompt)] },
				})
				expect(sent.status, await sent.text()).toBe(200)

				const lastIdle = async () =>
					(await listAllEvents(session.id)).findLast(({ type }) => type === "session.status_idle")
				await expect
					.poll(async () => (await lastIdle())?.stop_reason?.type, { timeout: 60_000 })
					.toBe("requires_action")
				const pause = await lastIdle()
				const pending = (await listAllEvents(session.id)).find(
					({ type }) => type === "agent.custom_tool_use",
				)
				const toolUseId = pending?.tool_use_id
				assert.ok(toolUseId && pause !== undefined)

				const answerWithImage = () =>
					apiFetch(eventsPath, {
						method: "POST",
						body: {
							events: [
								{
									type: "user.custom_tool_result",
									custom_tool_use_id: toolUseId,
									content: [pngImageBlock],
								},
							],
						},
					})
				const answered = await answerWithImage()
				expect(answered.status, await answered.text()).toBe(200)

				await expect
					.poll(
						async () =>
							(await listAllEvents(session.id)).some(
								({ type, seq }) => type === "session.status_idle" && seq > pause.seq,
							),
						{ timeout: 90_000 },
					)
					.toBe(true)

				const events = await listAllEvents(session.id)
				expect(
					events.filter(({ type }) => type === "session.error"),
					JSON.stringify(events),
				).toEqual([])
				expect(
					events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type,
				).toBe("end_turn")
				expect(events.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text).toBe(
					toolImageReply(harness),
				)

				if (transport === "openai") {
					const matching = openAI.requests
						.slice(openAIStart)
						.filter(({ body }) => JSON.stringify(body).includes(prompt))
					expect(matching.length).toBeGreaterThanOrEqual(2)
					const continuation = matching.at(-1)
					assert.ok(continuation)
					expect(containsBase64PngOrJpeg(JSON.stringify(continuation.body), harness)).toBe(true)
				} else if (transport === "chat") {
					const matching = provider.calls
						.slice(providerStart)
						.filter(
							({ path, body }) =>
								path?.endsWith("/chat/completions") &&
								readVendorRequest(body)?.prompt.task === prompt,
						)
					const continuation = matching.at(-1)
					assert.ok(continuation)
					expect(containsBase64PngOrJpeg(continuation.body, harness)).toBe(true)
				} else {
					const matching = provider.calls
						.slice(providerStart)
						.filter(({ path, body }) => path === "/v1/messages" && body.includes(prompt))
					expect(matching).toHaveLength(2)
					const continuation = matching[1]
					assert.ok(continuation)
					expect(containsBase64PngOrJpeg(continuation.body, harness)).toBe(true)
				}

				const storedResults = events.filter(({ type }) => type === "user.custom_tool_result")
				expect(storedResults).toHaveLength(1)
				const storedImage = storedResults[0]?.content
					?.map((block) => decodeImageBlock(block))
					.find((item) => item._tag === "Some")
				assert.ok(storedImage)
				expect(await fileBytes(storedImage.value.file_id)).toEqual(
					Buffer.from(mcpSamplePng, "base64"),
				)

				const openAIBeforeDup = openAI.requests.length
				const providerBeforeDup = provider.calls.length
				const duplicate = await answerWithImage()
				expect(duplicate.status).toBe(409)
				expect(openAI.requests).toHaveLength(openAIBeforeDup)
				expect(provider.calls).toHaveLength(providerBeforeDup)
			},
		)
	}

	it(
		"keeps BYOH v1 image refusals explicit and forwards session effort overrides and endpoint usage",
		{ tags: ["acceptance"], timeout: 120_000 },
		async () => {
			const { apiFetch, apiJson, createResource, listAllEvents, waitForSession } = helpers()
			const agent = await createResource("/v1/agents", {
				name: "Matrix BYOH v1",
				harness: "custom",
				model: { id: "research-v1", effort: "high" },
				tools: [
					{
						type: "custom",
						name: MATRIX_IMAGE_TOOL,
						description: "Request an owner-supplied reference.",
						input_schema: { type: "object", properties: {}, additionalProperties: false },
					},
				],
			})
			const environment = await createResource("/v1/environments", { name: "Matrix BYOH v1" })
			const callsBefore = custom.calls.length

			const refusedUser = await apiFetch("/v1/sessions", {
				method: "POST",
				body: {
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [
						{
							type: "user.message",
							content: [{ type: "text", text: "Reject BYOH v1 user image." }, pngImageBlock],
						},
					],
				},
			})
			expect(refusedUser.status).toBe(400)
			expect(await refusedUser.text()).toContain(
				"The custom harness does not accept images in user messages",
			)
			expect(custom.calls).toHaveLength(callsBefore)

			const session = await createResource("/v1/sessions", {
				agent: {
					type: "agent",
					id: agent.id,
					version: 1,
					overrides: { effort: "low" },
				},
				environment_id: environment.id,
			})
			const eventsPath = `/v1/sessions/${session.id}/events`
			const sentText = await apiFetch(eventsPath, {
				method: "POST",
				body: { events: [userMessage(customTextPrompt)] },
			})
			expect(sentText.status, await sentText.text()).toBe(200)
			await waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === 1,
				60_000,
			)

			const textCall = custom.calls
				.slice(callsBefore)
				.find(({ input }) => input === customTextPrompt)
			assert.ok(textCall)
			expect(textCall.effort).toBe("low")

			const turn1Events = await listAllEvents(session.id)
			expect(turn1Events.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text).toBe(
				customTextReply,
			)
			const receipts = await apiJson<{ readonly data: ReadonlyArray<unknown> }>(
				`/v1/sessions/${session.id}/usage/requests`,
			)
			expect(receipts.status).toBe(200)
			expect(receipts.body.data).toEqual([])

			const sentTool = await apiFetch(eventsPath, {
				method: "POST",
				body: { events: [userMessage(customToolTextPrompt)] },
			})
			expect(sentTool.status, await sentTool.text()).toBe(200)
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).findLast(({ type }) => type === "session.status_idle")
							?.stop_reason?.type,
					{ timeout: 60_000 },
				)
				.toBe("requires_action")
			const pending = (await listAllEvents(session.id)).find(
				({ type }) => type === "agent.custom_tool_use",
			)
			assert.ok(pending?.tool_use_id)

			const callsBeforeToolRefusal = custom.calls.length
			const refusedToolImage = await apiFetch(eventsPath, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.custom_tool_result",
							custom_tool_use_id: pending.tool_use_id,
							content: [pngImageBlock],
						},
					],
				},
			})
			expect(refusedToolImage.status).toBe(400)
			expect(await refusedToolImage.text()).toContain(
				"The custom harness does not accept images in custom tool results",
			)
			expect(custom.calls).toHaveLength(callsBeforeToolRefusal)

			const answeredText = await apiFetch(eventsPath, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.custom_tool_result",
							custom_tool_use_id: pending.tool_use_id,
							content: [{ type: "text", text: "text fallback" }],
						},
					],
				},
			})
			expect(answeredText.status, await answeredText.text()).toBe(200)
			await waitForSession(
				session.id,
				(state) => state.status === "idle" && state.turn === 2,
				60_000,
			)
			const finalEvents = await listAllEvents(session.id)
			expect(finalEvents.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text).toBe(
				customToolTextReply,
			)
		},
	)

	it(
		"rejects revoked/deleted image file_id references without dispatching to providers",
		{ tags: ["acceptance"], timeout: 90_000 },
		async () => {
			const { apiFetch, createResource, uploadFile } = helpers()
			const uploaded = await uploadFile(
				"filename=revoked.png",
				Buffer.from(mcpSamplePng, "base64"),
				{ "content-type": "image/png" },
			)
			expect(uploaded.status, await uploaded.clone().text()).toBe(201)
			const file = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
				await uploaded.json(),
			)
			const deleted = await apiFetch(`/v1/files/${file.id}`, { method: "DELETE" })
			expect(deleted.status, await deleted.text()).toBe(200)

			const agent = await createResource("/v1/agents", {
				name: "Matrix revoked file",
				harness: "pi",
				model: "gpt-5.4",
			})
			const environment = await createResource("/v1/environments", { name: "Matrix revoked file" })
			const session = await createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			const openAIBefore = openAI.requests.length
			const rejected = await apiFetch(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: {
					events: [
						{
							type: "user.message",
							content: [
								{ type: "text", text: "Use deleted file." },
								{ type: "image", source: { type: "file", file_id: file.id } },
							],
						},
					],
				},
			})
			expect([400, 404]).toContain(rejected.status)
			expect(openAI.requests).toHaveLength(openAIBefore)
		},
	)
})
