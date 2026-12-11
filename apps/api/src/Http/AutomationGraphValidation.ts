import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import type { AutomationPolling } from "@checkfu/sdk/AutomationPolling"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { pollRequest, pollSetups } from "@checkfu/integrations/polling"
import { criteriaArtifactRead } from "@checkfu/domain/Automation/AgentCriteria"
import type { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import {
	decodeGraph,
	encodeGraph,
	graphProblems,
	hasWorkflowTemplateReference,
	isWorkflowResource,
	isDefaultGraph,
} from "@checkfu/domain/Automation/Graph"
import type { AutomationGraph } from "@checkfu/domain/Automation/Graph"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import type { UpdateAutomationBody } from "./Api.ts"
import { SYSTEM_ONE_KEY_ENV, SYSTEM_ONE_KEY_MESSAGE } from "../Judgment/SystemOne.ts"
import {
	CLOUDFLARE_DECISION_MESSAGE,
	CloudflareDecisionGateway,
} from "../Judgment/CloudflareDecisionGateway.ts"
import { optionalSecret } from "../Secrets.ts"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import type { makeWorkflowResourceAccess } from "../Workflow/WorkflowResourceAccess.ts"
import { workflowResourceId } from "../Workflow/WorkflowResourceAccess.ts"
import type {
	WorkspaceCredential,
	WorkspaceCredentialCheck,
} from "../Connection/WorkspaceCredentials.ts"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { cloudflareDecisionModel, isDecisionCredentialProvider } from "@checkfu/sdk/Schemas"
import { reject } from "./HttpHelpers.ts"

export const graphOfSnapshot = (text: string | undefined): AutomationGraph =>
	Option.getOrThrowWith(
		decodeGraph(text),
		() => new Error("The automation's stored nodes cannot be read."),
	)

export const graphOf = (
	payload: Pick<UpdateAutomationBody, "start" | "nodes" | "connections">,
	current: AutomationGraph,
) =>
	Effect.gen(function* () {
		if ((payload.start === undefined) !== (payload.nodes === undefined)) {
			return yield* reject(400, "Send start and nodes together.", {
				code: ERROR_CODES.automationGraphUnusable,
			})
		}
		const connections = payload.connections ?? current.connections
		return {
			start: payload.start ?? current.start,
			nodes: payload.nodes ?? current.nodes,
			...(connections === undefined || Object.keys(connections).length === 0
				? {}
				: { connections }),
		}
	})

export const validateGraph = (
	graph: AutomationGraph,
	text?: string | null,
	defaults?: Parameters<typeof graphProblems>[2],
) => {
	const problems = graphProblems(graph, text ?? undefined, defaults)
	return problems.length === 0
		? Effect.void
		: reject(400, problems.join("\n"), { code: ERROR_CODES.automationGraphUnusable })
}

const invalidCatalogPoll = () =>
	reject(400, "Choose an available catalog poll and enter its required settings.")

export const validateCatalogPoll = Effect.fnUntraced(function* (
	polling?: AutomationPolling | null,
) {
	if (polling === undefined || polling === null || !("kind" in polling)) {
		return
	}
	const setup = pollSetups(polling.source).find(({ id }) => id === polling.poll)
	if (setup === undefined) {
		return yield* invalidCatalogPoll()
	}
	const { settings = {}, inputs = {} } = polling
	if (
		Object.keys(settings).some((key) => !setup.settings.some(({ id }) => id === key)) ||
		Object.keys(inputs).some((key) => !setup.inputs.some(({ id }) => id === key))
	) {
		return yield* invalidCatalogPoll()
	}
	const url = yield* Effect.try({
		try: () =>
			pollRequest(polling.source, polling.poll, {
				settings,
				inputs,
				cursor: null,
				nowMs: 0,
			}).url,
		catch: () => null,
	}).pipe(Effect.option)
	if (Option.isNone(url) || parsePublicHttpsWebhookUrl(url.value) === null) {
		return yield* invalidCatalogPoll()
	}
})

export const workflowCredentialValidation = (hasCredential: WorkspaceCredentialCheck) =>
	Effect.fnUntraced(function* (
		graph: AutomationGraph,
		workspaceId: WorkspaceId,
		pollingCredential?: WorkspaceCredential,
	) {
		const check = (location: string, credential: WorkspaceCredential) =>
			Effect.flatMap(hasCredential(workspaceId, credential), (available) =>
				available
					? Effect.void
					: reject(400, `${location}: choose an available workspace vault credential.`, {
							code: ERROR_CODES.automationGraphUnusable,
						}),
			)
		for (const [id, node] of Object.entries(graph.nodes)) {
			if (node.type === "model") {
				const registry = yield* ProviderCredentialRegistry
				const credential =
					registry === null
						? null
						: yield* registry.getProviderCredential(node.provider_credential_id, workspaceId)
				if (credential?.provider !== "openrouter") {
					return yield* reject(
						400,
						`${id}: choose an available OpenRouter provider credential in this workspace.`,
						{
							code: ERROR_CODES.automationGraphUnusable,
						},
					)
				}
			}
			const action = node.type === "each" ? node.do : node
			if (action.type === "tool") {
				yield* check(id, action)
			}
			if (action.type === "code") {
				for (const [name, credential] of Object.entries(action.tools ?? {})) {
					yield* check(`${id}.${name}`, credential)
				}
			}
			if (action.type === "http" && action.credential !== undefined) {
				yield* check(id, action.credential)
			}
		}
		if (pollingCredential !== undefined) {
			yield* check("Polling trigger", pollingCredential)
		}
	})

export const requireJudgment = (graph: AutomationGraph, workspaceId: WorkspaceId) =>
	Effect.gen(function* () {
		const decisions = Object.entries(graph.nodes).flatMap(([id, node]) => {
			const config =
				node.type === "decide"
					? node
					: node.type === "http" || node.type === "code" || node.type === "tool"
						? node.guard
						: node.type === "agent"
							? node.criteria
							: undefined
			return config === undefined
				? []
				: [
						{
							id,
							credential: config.provider_credential_id,
							gatewayModel:
								node.type === "decide" ? cloudflareDecisionModel(node.model ?? "") : undefined,
						},
					]
		})
		if (decisions.length === 0) {
			return
		}
		const registry = yield* ProviderCredentialRegistry
		const gatewayDecisions = decisions.filter(({ gatewayModel }) => gatewayModel !== undefined)
		if (
			gatewayDecisions.some(
				({ credential, gatewayModel }) => credential !== undefined || gatewayModel === "",
			)
		) {
			return yield* reject(400, "Use a gateway model ID with the deployment credential.", {
				code: ERROR_CODES.decisionModelUnavailable,
			})
		}
		if (gatewayDecisions.length > 0) {
			const gateway = yield* CloudflareDecisionGateway
			const available = yield* gateway.available.pipe(
				Effect.catch(() => reject(503, "The decision gateway could not be reached.")),
			)
			if (!available) {
				return yield* reject(400, CLOUDFLARE_DECISION_MESSAGE, {
					code: ERROR_CODES.decisionModelUnavailable,
				})
			}
		}
		const needsDeploymentKey = decisions.some(
			({ credential, gatewayModel }) => credential === undefined && gatewayModel === undefined,
		)
		if (
			needsDeploymentKey &&
			(yield* optionalSecret(SYSTEM_ONE_KEY_ENV).pipe(Effect.orDie)) === null
		) {
			return yield* reject(400, SYSTEM_ONE_KEY_MESSAGE, {
				code: ERROR_CODES.decisionModelUnavailable,
			})
		}
		const checked = new Set<string>()
		for (const { id, credential } of decisions) {
			if (credential === undefined || checked.has(credential)) {
				continue
			}
			const record =
				registry === null ? null : yield* registry.getProviderCredential(credential, workspaceId)
			if (!isDecisionCredentialProvider(record?.provider)) {
				return yield* reject(400, `${id}: choose an available decision model credential.`, {
					code: ERROR_CODES.decisionModelUnavailable,
				})
			}
			checked.add(credential)
		}
	})

export const storedGraph = (graph: AutomationGraph) => {
	if (isDefaultGraph(graph)) {
		return Effect.succeed<{ readonly graph?: string }>({})
	}
	const text = encodeGraph(graph)
	return text === undefined
		? reject(400, "The automation's nodes are too long to store.", {
				code: ERROR_CODES.automationGraphUnusable,
			})
		: Effect.succeed({ graph: text })
}

export const workflowResourceValidation = (
	canUse: Effect.Success<typeof makeWorkflowResourceAccess>,
	automations: Effect.Success<typeof Automation>,
) =>
	Effect.fnUntraced(function* (graph: AutomationGraph, workspace: WorkspaceId) {
		for (const [id, node] of Object.entries(graph.nodes)) {
			const candidate = node.type === "each" ? node.do : node
			const source = node.type === "agent" ? node.criteria?.source : undefined
			const action = source === undefined ? candidate : criteriaArtifactRead(source)
			const branches =
				node.type === "parallel"
					? Object.entries(node.branches).flatMap(([name, branch]) =>
							"start" in branch ? [] : [[`${id}.${name}`, branch.automation_id] as const],
						)
					: node.type === "each" && action.type === "run"
						? [[id, action.automation_id] as const]
						: []
			for (const [step, childId] of branches) {
				const child = yield* automations.get(childId)
				if (
					child.workspace_id !== workspace ||
					child.status === "" ||
					child.status === "archived"
				) {
					return yield* reject(
						400,
						`${step}: choose an available child Automation in this workspace.`,
						{
							code: ERROR_CODES.automationGraphUnusable,
						},
					)
				}
			}
			if (!isWorkflowResource(action)) {
				continue
			}
			const resource = workflowResourceId(action)
			if (
				resource !== null &&
				!hasWorkflowTemplateReference(resource) &&
				!(yield* canUse(workspace, action))
			) {
				return yield* reject(400, `${id}: choose an available resource in this workspace.`, {
					code: ERROR_CODES.automationGraphUnusable,
				})
			}
		}
	})
