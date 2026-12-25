import { DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS } from "@checkfu/domain/Automation"
import type { CreateAutomationBody } from "@checkfu/sdk/Api"
import { expect } from "vitest"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

export const WORKER_SETUP_TIMEOUT = 480_000

export type WorkflowGraph = Pick<typeof CreateAutomationBody.Encoded, "start" | "nodes">

export const reviewGraph = {
	start: "review",
	nodes: {
		review: {
			type: "approve",
			message: "Review the request",
			timeout: 2 * DEFAULT_AUTOMATION_RUN_DEADLINE_SECONDS,
			then: { approved: "done", declined: null, timed_out: null },
		},
		done: { type: "end" },
	},
} satisfies WorkflowGraph

export const delegationGraph = (id: string): WorkflowGraph => ({
	start: "child",
	nodes: {
		child: { type: "run", automation_id: id, then: { out: "done", error: "done" } },
		done: { type: "end" },
	},
})

export const automationWorkflowTestFixture = (
	stack: "AutomationWorkflowFixture" | "AutomationWorkflowRestartFixture",
) => {
	let worker: Awaited<ReturnType<typeof startAlchemyDev>>
	let agentId: string
	let environmentId: string
	const start = async (stage?: string, signal?: AbortSignal) => {
		worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
			...(signal === undefined ? {} : { signal }),
			// Bindings can restart the API after its first readiness line.
			waitForApply: true,
			fixture: {
				config: `apps/api/test/workerd/${stack}.stack.ts`,
				stack,
				worker: "ApiWorker",
			},
		})
	}
	const { apiJson, createResource } = piSessionHelpers({
		baseUrl: () => worker.baseUrl,
		agentId: () => agentId,
		environmentId: () => environmentId,
	})
	const workflow = (name: string, graph: WorkflowGraph): typeof CreateAutomationBody.Encoded => ({
		...graph,
		name,
		agent: agentId,
		environment_id: environmentId,
		initial_events: [userMessage("Review the delivery")],
	})
	const createWorkflow = async (body: typeof CreateAutomationBody.Encoded, signal: AbortSignal) => {
		const response = await apiJson<{ readonly id: string }>("/v1/automations", {
			method: "POST",
			headers: { "idempotency-key": crypto.randomUUID() },
			body,
			signal,
		})
		expect(response.status, JSON.stringify(response.body)).toBe(201)
		return response.body.id
	}
	const setup = async () => {
		await start()
		const [agent, environment] = await Promise.all([
			createResource("/v1/agents", { name: "Workflow fixture", model: TEST_MODEL }),
			createResource("/v1/environments", { name: "Workflow environment" }),
		])
		agentId = agent.id
		environmentId = environment.id
	}
	return {
		apiJson,
		createWorkflow,
		workflow,
		setup,
		start,
		worker: () => worker,
		resources: () => ({ agentId, environmentId }),
		stop: async () => worker?.stop(),
	}
}
