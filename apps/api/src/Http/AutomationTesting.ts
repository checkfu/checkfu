import type { AutomationRunStep } from "@checkfu/sdk/AutomationRuns"
import {
	DEFAULT_DECIDE_MODEL,
	Judgment,
	MAX_AUTOMATION_DELIVERY_BODY_LENGTH,
	WorkflowCode,
	absentReferences,
	automationTriggerType,
	renderStartingMessage,
	renderTemplate,
	walkGraph,
} from "@checkfu/domain/Automation"
import type { AutomationGraph } from "@checkfu/domain/Automation"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import type * as Digest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type * as Schema from "effect/Schema"
import type { BudgetedJudgment } from "../Judgment/BudgetedJudgment.ts"
import { checkAutomationHttpRequest } from "../Workflow/AutomationHttp.ts"
import { workflowModelPromptProblem } from "../Workflow/AutomationModel.ts"
import { checkWorkflowMemory } from "../Workflow/AutomationResources.ts"
import {
	AutomationToolCatalog,
	automationMcpTools,
	checkAutomationMcpTools,
	previewAutomationOpenApiRequest,
} from "../Workflow/AutomationTool.ts"
import { checkWorkflowArtifact } from "../Workflow/WorkflowArtifacts.ts"
import { checkWorkflowFileWrite } from "../Workflow/WorkflowFiles.ts"
import type { makeWorkflowResourceAccess } from "../Workflow/WorkflowResourceAccess.ts"
import { workflowResourceUnavailable } from "../Workflow/WorkflowResourceAccess.ts"
import type { HandlerError, TestAutomationBody } from "./Api.ts"
import type { workflowCredentialValidation } from "./AutomationGraphValidation.ts"
import { requireJudgment, storedGraph, validateGraph } from "./AutomationGraphValidation.ts"
import { reject } from "./HttpHelpers.ts"

export type WorkflowResourceCheck = (
	graph: AutomationGraph,
	workspace: WorkspaceId,
) => Effect.Effect<void, HandlerError>

export const testAutomationTools = Effect.fnUntraced(function* (
	graph: AutomationGraph,
	random: SecureRandom.SecureRandom["Service"],
	workspaceId: WorkspaceId,
	checkWorkflowCredentials: ReturnType<typeof workflowCredentialValidation>,
	checkWorkflowResources: WorkflowResourceCheck,
) {
	yield* validateGraph(graph)
	yield* storedGraph(graph)
	yield* checkWorkflowCredentials(graph, workspaceId)
	yield* checkWorkflowResources(graph, workspaceId)
	const tools = automationMcpTools(graph)
	if (tools.length === 0) {
		return { checked: 0, problems: [] }
	}
	const catalog = yield* AutomationToolCatalog
	return catalog === null
		? yield* reject(503, "The workflow tool catalog is currently unavailable.")
		: yield* checkAutomationMcpTools(tools, catalog, random)
})

export const testAutomation = Effect.fnUntraced(function* (
	{ start, nodes, connections, text, trigger, step }: TestAutomationBody,
	workspaceId: WorkspaceId,
	checkWorkflowCredentials: ReturnType<typeof workflowCredentialValidation>,
	checkWorkflowResources: WorkflowResourceCheck,
	digest: Digest.Digest["Service"],
	canUseWorkflowResource: Effect.Success<typeof makeWorkflowResourceAccess>,
	budgeted: BudgetedJudgment,
	preview?: { readonly id: string; readonly values: Schema.JsonObject },
) {
	const graph = { start, nodes, ...(connections === undefined ? {} : { connections }) }
	yield* validateGraph(graph, text)
	yield* storedGraph(graph)
	yield* checkWorkflowCredentials(graph, workspaceId)
	yield* checkWorkflowResources(graph, workspaceId)
	const inputs: Array<AutomationRunStep> = []
	if (step === undefined) {
		yield* requireJudgment(graph, workspaceId)
	} else {
		if (!Object.hasOwn(nodes, step.node)) {
			return yield* reject(400, "Choose an existing workflow step to preview.")
		}
		const selectedNode = nodes[step.node]
		if (
			step.item !== undefined &&
			(selectedNode?.type !== "each" ||
				(selectedNode.do.type !== "http" && selectedNode.do.type !== "tool"))
		) {
			return yield* reject(
				400,
				"Choose an item only for a For each step with an HTTP or tool action.",
			)
		}
		const samples = step.samples ?? {}
		if (
			new TextEncoder().encode(JSON.stringify(samples)).length > MAX_AUTOMATION_DELIVERY_BODY_LENGTH
		) {
			return yield* reject(400, "The sample step outputs are too large.")
		}
		for (const [node, { answer, ...sample }] of Object.entries(samples)) {
			const source = Object.hasOwn(nodes, node) ? nodes[node] : undefined
			if (source === undefined || node === step.node) {
				return yield* reject(400, `Choose another workflow step for sample ${node}.`)
			}
			inputs.push({ node, type: source.type, exit: answer ?? null, ...sample })
		}
	}
	if (
		new TextEncoder().encode(JSON.stringify(trigger.body)).length >
		MAX_AUTOMATION_DELIVERY_BODY_LENGTH
	) {
		return yield* reject(400, "The sample trigger body is too large.")
	}
	const source = trigger.source ?? null
	const context = {
		type: trigger.type ?? automationTriggerType(source, "manual"),
		source,
		event: trigger.event ?? null,
		scheduled_at:
			trigger.scheduled_at === undefined ? null : DateTime.formatIso(trigger.scheduled_at),
		body: trigger.body,
	} as const
	const judgment = budgeted(yield* Judgment, workspaceId)
	const code = Option.getOrUndefined(yield* Effect.serviceOption(WorkflowCode))
	const outcome = yield* walkGraph(
		graph,
		() => context,
		(node, decide, state) =>
			judgment.ask({
				node,
				model: decide.model ?? DEFAULT_DECIDE_MODEL,
				state,
				question: decide.question,
				...(decide.provider_credential_id === undefined
					? {}
					: { provider_credential_id: decide.provider_credential_id }),
			}),
		undefined,
		false,
		code === undefined || preview === undefined
			? undefined
			: (id, request) =>
					code.run({
						call_id: `${preview.id}/${id}`,
						workspace_id: workspaceId,
						request: { ...request, state: preview.values, large_outputs: true },
					}),
		step === undefined
			? undefined
			: {
					node: step.node,
					...(step.item === undefined ? {} : { item: step.item }),
					inputs,
					checkHttp: (request) =>
						checkAutomationHttpRequest(request).pipe(
							Effect.map(({ url, headers }) => ({
								method: request.method,
								url,
								header_names: [...headers.keys()],
								body: request.body ?? null,
							})),
						),
					checkTool: previewAutomationOpenApiRequest,
					checkResource: (request) =>
						Effect.gen(function* () {
							if (!(yield* canUseWorkflowResource(workspaceId, request))) {
								return yield* Effect.fail(workflowResourceUnavailable(request))
							}
							switch (request.type) {
								case "artifact":
									return yield* checkWorkflowArtifact(digest, request)
								case "memory":
									return yield* checkWorkflowMemory(request)
								default:
									return yield* checkWorkflowFileWrite(request)
							}
						}),
				},
	)
	const absent = absentReferences(
		graph,
		context,
		step === undefined
			? outcome.steps.map(({ node }, index) => ({ node, steps: outcome.steps.slice(0, index) }))
			: [{ node: step.node, steps: inputs }],
		{
			...(text === undefined ? {} : { startingMessage: text }),
			...(step?.item === undefined ? {} : { item: step.item }),
		},
	)
	const references = absent.length === 0 ? {} : { absent_references: absent }
	if (outcome.kind === "failed") {
		return {
			...references,
			verdict: "failed" as const,
			steps: outcome.steps,
			...(outcome.action === undefined ? {} : { action: outcome.action }),
			text: null,
			error: {
				type: outcome.error_type,
				message: outcome.message,
			},
		}
	}
	const lastStep = outcome.steps.at(-1)
	const lastNode = lastStep === undefined ? undefined : graph.nodes[lastStep.node]
	if (step !== undefined && outcome.kind === "waiting" && lastNode?.type === "model") {
		const prompt = renderTemplate(lastNode.prompt, context, inputs)
		const problem = workflowModelPromptProblem(prompt)
		if (problem === undefined) {
			return {
				...references,
				verdict: outcome.kind,
				steps: outcome.steps,
				text: null,
				model_prompt: prompt,
				error: null,
			}
		}
		const error = { type: problem.error_type, message: problem.message }
		const previewStep: AutomationRunStep = { node: step.node, type: "model", exit: "error", error }
		return { ...references, verdict: "failed" as const, steps: [previewStep], text: null, error }
	}
	const promptText = (lastNode?.type === "agent" ? lastNode.prompt : undefined) ?? text
	if (outcome.kind !== "agent" || promptText === undefined) {
		return {
			...references,
			verdict: outcome.kind,
			steps: outcome.steps,
			...(outcome.action === undefined ? {} : { action: outcome.action }),
			text: null,
			error: null,
			...(outcome.http_request === undefined ? {} : { http_request: outcome.http_request }),
			...(outcome.kind === "completed" && outcome.result !== undefined
				? { result: outcome.result }
				: {}),
		}
	}
	const prompt = renderStartingMessage(
		promptText,
		() => context,
		step === undefined ? outcome.steps : inputs,
	)
	return prompt.ok
		? { ...references, verdict: outcome.kind, steps: outcome.steps, text: prompt.text, error: null }
		: {
				...references,
				verdict: "failed" as const,
				steps: outcome.steps,
				text: null,
				error: {
					type: prompt.error_type,
					message: prompt.message,
				},
			}
})
