import { toolUseEventId } from "@checkfu/domain/Session/Session.id"
import { Checkfu } from "@checkfu/sdk"
import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { CredentialId, VaultId } from "@checkfu/sdk/Schemas"
import type { AgentHarness, AutomationGraph } from "@checkfu/sdk/Schemas"
import * as Data from "effect/Data"
import * as Predicate from "effect/Predicate"
import * as Redacted from "effect/Redacted"
import type * as Schema from "effect/Schema"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
	SESSION_AUTOMATION_MCP_NAME,
	SESSION_AUTOMATION_MCP_URL,
} from "../../src/Workflow/SessionAutomationConnector.ts"
import { codexToolOutputs, startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { productModels } from "./HarnessProductJourney.ts"
import {
	aliasOf,
	decodeProductResults,
	isToolResult,
	modelToolName,
	readVendorRequest,
	vendorToolAnswer,
} from "./HarnessProductMessages.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { startScriptedMessagesServer } from "./ScriptedMessagesServer.ts"
import { startAlchemyDev, TEST_API_KEY, userMessage } from "./WorkerdStack.ts"

const createTool = `mcp__${SESSION_AUTOMATION_MCP_NAME}__create_follow_up`
const reminder = "CI follow-up: the current run failed."
const toolCallId = "call_create_follow_up"
const confirmation = "Scheduled the CI follow-up."
const scopedUrl = "https://tools.example.com/mcp"
const token = "follow-up-test-token"
const plans = new Map<string, Schema.JsonObject>()
const ci = {
	id: 730,
	conclusion: "success",
	name: "CI",
	html_url: "https://ci.example.com/runs/730",
}

const planFor = (text: string) => [...plans].find(([prompt]) => text.includes(prompt))?.[1]
const followUpToolName = (name: string): boolean => {
	const alias = aliasOf(name)
	return (
		name === createTool ||
		(alias?.startsWith(`mcp__${SESSION_AUTOMATION_MCP_NAME}__create_`) === true &&
			createTool.startsWith(alias))
	)
}

const modelProviders = async () => {
	const openAI = await startFakeOpenAIResponsesServer((request) => {
		const plan = planFor(request.lastUserText)
		if (plan === undefined) {
			return { kind: "reply", text: "Received the follow-up." }
		}
		const codex = request.model === productModels.codex
		const outputs = codex ? codexToolOutputs(request) : request.toolOutputs
		if (outputs.some((output) => output.includes("auto_"))) {
			return { kind: "reply", text: confirmation }
		}
		const name = request.toolNames.find(followUpToolName)
		if (name !== undefined) {
			return { kind: "tool_call", name, arguments: plan, callId: toolCallId }
		}
		if (!codex && request.toolNames.includes("tool_search") && outputs.length === 0) {
			return { kind: "tool_call", name: "tool_search", arguments: { query: "create follow up" } }
		}
		return { kind: "reply", text: "The follow-up tool is unavailable." }
	})
	const provider = await startScriptedMessagesServer(({ body, model, path }) => {
		if (path?.endsWith("/chat/completions")) {
			const request = readVendorRequest(body)
			if (request === undefined) {
				return { text: "Received the follow-up." }
			}
			const plan = planFor(request.prompt.task)
			if (plan === undefined) {
				return { text: "Received the follow-up." }
			}
			if (
				request.prompt.completed_tool_calls.some(
					({ result, is_error }) => !is_error && result.includes("auto_"),
				)
			) {
				return { text: confirmation }
			}
			return vendorToolAnswer(request, { tool: createTool, id: toolCallId, input: plan })
		}
		const plan = planFor(body)
		if (plan === undefined) {
			return { text: "Received the follow-up." }
		}
		const { messages } = decodeProductResults(body)
		const results = messages.flatMap(({ content }) =>
			typeof content === "string" ? [] : content.filter(isToolResult),
		)
		if (results.some(({ tool_use_id }) => tool_use_id === toolCallId)) {
			return { text: confirmation }
		}
		const name = modelToolName(
			body,
			createTool,
			model === productModels["claude-code"].split("/")[1],
		)
		return name === undefined
			? { text: "The follow-up tool is unavailable." }
			: { tool: name, id: toolCallId, input: plan }
	})
	const custom = await startScriptedCustomHarnessServer((request) => {
		const plan = planFor(request.input)
		if (plan === undefined) {
			return { version: 1, type: "reply", text: "Received the follow-up." }
		}
		return request.tool_results.some(({ id }) => id === toolCallId)
			? { version: 1, type: "reply", text: confirmation }
			: { version: 1, type: "tool_call", id: toolCallId, name: createTool, arguments: plan }
	})
	return { openAI, provider, custom }
}

let providers: Awaited<ReturnType<typeof modelProviders>> | undefined
let upstream: Awaited<ReturnType<typeof startFakeMcpServer>> | undefined
let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
let api: Checkfu
class FollowUpFirstTurnExhausted extends Data.TaggedError("FollowUpFirstTurnExhausted")<{
	readonly message: string
	readonly reason: string
	readonly cause: unknown
}> {}
const isNativeReplyFailure = (error: unknown) =>
	Predicate.isTagged("FollowUpFirstTurnExhausted")(error) &&
	"reason" in error &&
	error.reason === "native_harness_unavailable"
const unexpectedGapFailures: Array<unknown> = []

beforeAll(async () => {
	providers = await modelProviders()
	upstream = await startFakeMcpServer([token], { listWorkflowRuns: () => [ci] })
	worker = await startAlchemyDev(providers.openAI.baseUrl, upstream.url, undefined, {
		anthropicBaseUrl: providers.provider.baseUrl,
		deepSeekBaseUrl: providers.provider.baseUrl,
		openRouterBaseUrl: providers.provider.baseUrl,
		customHarness: providers.custom.registration,
		oauthProviderUrl: upstream.url,
		waitForApply: true,
		startupTimeoutMs: 900_000,
		fixture: {
			config: "apps/api/test/workerd/ProviderCredentialsFixture.stack.ts",
			stack: "ProviderCredentialsFixture",
			worker: "ApiWorker",
			harness: true,
		},
	})
	api = new Checkfu({
		baseURL: worker.baseUrl,
		apiKey: TEST_API_KEY,
		dangerouslyAllowBrowser: true,
	})
}, 960_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await Promise.all([
			providers?.openAI.close(),
			providers?.provider.close(),
			providers?.custom.close(),
			upstream?.close(),
		])
	}
	if (unexpectedGapFailures.length > 0) {
		throw new AggregateError(unexpectedGapFailures, "Unexpected Session follow-up failures")
	}
}, 120_000)

const followUpJourney = async (harness: AgentHarness) => {
	const environment = await api.environments.create({ name: `Follow-up ${harness}` })
	const vault = await api.vaults.create({ display_name: `Follow-up ${harness}` })
	const credential = await api.vaults.credentials.create(vault.id, {
		display_name: "CI lookup",
		auth: {
			type: "static_secret",
			scope: { match: "exact", targets: [scopedUrl] },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
			token: Redacted.make(token),
		},
	})
	const agent = await api.agents.create({
		name: `Follow-up ${harness}`,
		harness,
		model: productModels[harness],
		mcp_servers: [
			{ type: "url", name: SESSION_AUTOMATION_MCP_NAME, url: SESSION_AUTOMATION_MCP_URL },
			{ type: "url", name: "ci", url: scopedUrl },
		],
		tools: [SESSION_AUTOMATION_MCP_NAME, "ci"].map((mcp_server_name) => ({
			type: "mcp_toolset" as const,
			mcp_server_name,
			default_config: { permission_policy: { type: "always_allow" as const } },
		})),
	})
	const session = await api.sessions.create({
		agent: agent.id,
		environment_id: environment.id,
		vault_ids: [VaultId.make(vault.id)],
		mcp_server_credentials: [
			{
				mcp_server_name: "ci",
				credential_id: CredentialId.make(credential.id),
			},
		],
	})
	const graph = {
		start: "check",
		nodes: {
			check: {
				type: "code",
				timeout: 60,
				script: `
						const { workflow_runs } = await tools.runs({ repo: "acme/api", branch: "main" })
						const failed = workflow_runs.find((run) => run.conclusion === "failure")
						if (!failed || load("seen") === failed.id) {
							return false
						}
						store("seen", failed.id)
						return true
					`,
				tools: {
					runs: {
						target: { type: "mcp", url: scopedUrl, name: "list_workflow_runs" },
						vault_id: vault.id,
						credential_id: credential.id,
					},
				},
				then: { out: "changed", error: null },
			},
			changed: {
				type: "if",
				cases: [
					{
						when: { all: [{ value: "{{nodes.check.output}}", op: "equals", to: true }] },
						then: "message",
					},
				],
				else: null,
			},
			message: {
				type: "message",
				session_id: session.id,
				text: reminder,
				then: { out: "done", error: null },
			},
			done: { type: "end" },
		},
	} satisfies AutomationGraph
	const prompt = `Schedule my CI follow-up for ${harness}.`
	const name = `CI follow-up ${harness}`
	plans.set(prompt, {
		...graph,
		name,
		idempotency_key: "my-ci-follow-up",
		schedule: { type: "cron", expression: "*/5 * * * *", timezone: "UTC" },
	})
	ci.conclusion = "success"
	await api.sessions.events.send(session.id, { events: [userMessage(prompt)] })
	try {
		await expect
			.poll(
				async () => {
					const { data } = await api.automations.list()
					return data.find((item) => item.name === name)
				},
				{ timeout: 240_000 },
			)
			.toBeDefined()
	} catch (error) {
		const { status, turn } = await api.sessions.retrieve(session.id)
		const events = (await api.sessions.events.list(session.id, { limit: 100 })).data
		const idle = events.find((event) => event.type === "session.status_idle" && event.turn === 1)
		if (idle?.type === "session.status_idle" && idle.stop_reason.type === "retries_exhausted") {
			const failure = events.findLast(
				(event) => event.type === "session.error" && event.seq < idle.seq,
			)
			const reason = failure?.type === "session.error" ? failure.error.type : "unknown"
			throw new FollowUpFirstTurnExhausted({
				message: `The first turn exhausted its retries before creating a follow-up (${reason}).`,
				reason,
				cause: error,
			})
		}
		const requests = providers?.openAI.requests
			.filter(({ userTexts }) => userTexts.some((text) => text.includes(prompt)))
			.map(({ model, toolNames }) => ({ model, toolNames }))
		throw new Error(
			`No follow-up was saved. ${JSON.stringify({ status, turn, events: events.map(({ type }) => type), requests })}`,
			{ cause: error },
		)
	}
	const { data } = await api.automations.list()
	const saved = data.find((item) => item.name === name)
	if (saved === undefined) {
		throw new Error("The follow-up could not be read.")
	}
	expect(saved.creator_session_id).toBe(session.id)
	expect(saved.schedule).toMatchObject({ expression: "*/5 * * * *" })

	const run = async () => {
		const queued = await api.automations.run(saved.id)
		await expect
			.poll(
				async () => {
					const { status: latest } = await api.automationRuns.retrieve(queued.id)
					return latest !== "queued" && latest !== "running"
				},
				{
					timeout: 45_000,
				},
			)
			.toBe(true)
		return api.automationRuns.retrieve(queued.id)
	}
	const expectStatus = (
		finished: Awaited<ReturnType<typeof run>>,
		status: "skipped" | "succeeded",
	) => {
		expect(finished.status, JSON.stringify({ error: finished.error, steps: finished.steps })).toBe(
			status,
		)
	}
	expectStatus(await run(), "skipped")
	ci.conclusion = "failure"
	const red = harness === "pi" ? undefined : await run()
	// A scheduled check and a manual check can read the same state before either commits.
	if (red === undefined || red.error?.type === "code_state_conflict") {
		await expect
			.poll(
				async () => {
					const { data } = await api.automations.runs.list(saved.id)
					return data.some(
						({ status, trigger }) => status === "succeeded" && trigger.type === "schedule",
					)
				},
				{ timeout: 360_000, interval: 1000 },
			)
			.toBe(true)
	} else {
		expectStatus(red, "succeeded")
	}
	expectStatus(await run(), "skipped")
	const events = await api.sessions.events.list(session.id, { limit: 100 })
	expect(
		events.data.filter(
			(event) => event.type === "user.message" && JSON.stringify(event.content).includes(reminder),
		),
	).toHaveLength(1)
	const receipts = await api.sessions.events.list(session.id, {
		order: "asc",
		limit: 100,
		types: ["agent.mcp_tool_use", "agent.mcp_tool_result"],
	})
	const receiptId = toolUseEventId(session.id, saved.id)
	expect(
		receipts.data.filter((event) => event.type === "agent.mcp_tool_use" && event.id === receiptId),
	).toEqual([
		expect.objectContaining({
			name: "create_follow_up",
			mcp_server_name: SESSION_AUTOMATION_MCP_NAME,
		}),
	])
	expect(
		receipts.data.filter(
			(event) => event.type === "agent.mcp_tool_result" && event.tool_use_id === receiptId,
		),
	).toEqual([
		expect.objectContaining({ is_error: false, content: [{ type: "text", text: saved.id }] }),
	])
	await api.sessions.delete(session.id)
	expect((await api.automations.retrieve(saved.id)).status).toBe("archived")
}

const journeyOptions = { timeout: 700_000, tags: ["acceptance"] }
it.for(AGENT_HARNESSES.filter((harness) => harness !== "claude-code"))(
	"creates a scoped scheduled follow-up and delivers one message on %s",
	journeyOptions,
	async (harness, { annotate }) => {
		try {
			await followUpJourney(harness)
		} catch (error) {
			if (harness === "grok-build" && isNativeReplyFailure(error)) {
				await annotate(
					"Grok Build exhausted first-turn retries before calling the connector.",
					"expected harness failure",
				)
				return
			}
			throw error
		}
	},
)

it.fails(
	"creates a scheduled follow-up on Claude Code after its first-turn retry gap closes",
	journeyOptions,
	async () => {
		try {
			await followUpJourney("claude-code")
		} catch (error) {
			if (isNativeReplyFailure(error)) {
				throw error
			}
			unexpectedGapFailures.push(error)
		}
	},
)
