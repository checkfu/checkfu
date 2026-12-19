import { requiredFixedOpenApiParameters, schemaChild } from "@checkfu/authoring/openapi"
import {
	fixedHeaderRefused,
	matchesFixedRequestHeaders,
} from "../Connection/FixedRequestHeaders.ts"
import {
	resolveWorkflowToolUrl,
	WorkflowTool,
	WorkflowToolRefused,
	workflowToolOutcomeUnconfirmed,
} from "@checkfu/domain/Automation"
import type { WorkflowToolRequest } from "@checkfu/domain/Automation"
import type { AutomationToolNode, AutomationGraph, OpenApiOperation } from "@checkfu/sdk/Schemas"
import {
	AutomationHttpPreview,
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	MAX_AUTOMATION_TOOL_OUTPUT_BYTES,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Context from "effect/Context"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { harnessCall } from "../HarnessCall.ts"
import { ApiAnswer, buildRequest } from "@checkfu/pi/openapi"
import { SessionHostWorker } from "../Harness/SessionHost.ts"
import type { SessionHostShape } from "../Harness/SessionHost.ts"
import { MAX_TOOL_LIST_BYTES, McpCallOutcome, McpListOutcome, declineInput } from "@checkfu/pi/mcp"
import type { McpContinuation } from "@checkfu/pi/mcp"
import { makeWorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"
import type { WorkspaceCredentialCheck } from "../Connection/WorkspaceCredentials.ts"

const utf8 = new TextEncoder()
const decodeTools = Schema.decodeUnknownOption(McpListOutcome)
const decodeToolCall = Schema.decodeUnknownOption(McpCallOutcome)
const decodeOpenApi = Schema.decodeUnknownOption(ApiAnswer)
const parseJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json))

const refusal = (error_type: string, message: string) =>
	WorkflowToolRefused.make({ error_type, message, unrecoverable: false })

const oversizedInput = refusal("tool_input_too_large", "The tool arguments exceed 64 KiB.")
const toolInputFits = (args: Schema.JsonObject) =>
	utf8.encode(JSON.stringify(args)).length <= MAX_AUTOMATION_DECISION_INPUT_BYTES

const invalidOpenApiArguments = refusal(
	"tool_arguments_invalid",
	"The arguments do not fit this OpenAPI operation.",
)

const buildAutomationOpenApiRequest = Effect.fnUntraced(function* (
	operation: OpenApiOperation,
	args: Schema.JsonObject,
	url: string,
) {
	const literals = requiredFixedOpenApiParameters(operation, "headers")
	const declared = operation.parameters.flatMap(({ in: location, required, name, style }) => {
		const value =
			location === "header" && required && Object.hasOwn(literals, name)
				? literals[name]
				: undefined
		return value === undefined ? [] : [{ name, value, style }]
	})
	const headers = schemaChild(args, "headers")
	if (declared.some(({ name, value }) => schemaChild(headers, name) !== value)) {
		return yield* Effect.fail(invalidOpenApiArguments)
	}
	const request = yield* buildRequest(operation, args, url).pipe(
		Effect.mapError(() => invalidOpenApiArguments),
	)
	const fixedHeaders = declared.map(
		({ name, style, value }) =>
			[name, style === "json" ? JSON.stringify(value) : String(value)] as const,
	)
	if (!matchesFixedRequestHeaders(fixedHeaders, request.headers)) {
		return yield* Effect.fail(invalidOpenApiArguments)
	}
	return { request, fixedHeaders }
})

const decodeHttpPreview = Schema.decodeUnknownEffect(AutomationHttpPreview)

export const previewAutomationOpenApiRequest = ({
	target,
	arguments: args,
}: WorkflowToolRequest) => {
	if (target.type !== "openapi") {
		return Effect.undefined
	}
	if (!toolInputFits(args)) {
		return Effect.fail(oversizedInput)
	}
	return buildAutomationOpenApiRequest(target.operation, args, target.url).pipe(
		Effect.flatMap(({ request: { method, url, headers, body } }) =>
			decodeHttpPreview({
				method,
				url,
				header_names: [...new Set(headers.map(([name]) => name))],
				body: body ?? null,
			}).pipe(
				Effect.mapError(() =>
					refusal("tool_arguments_invalid", "The encoded request could not be previewed."),
				),
			),
		),
	)
}

const failed = refusal(
	"tool_failed",
	"The tool call did not complete. Check the tool before retrying.",
)
const networkFailure = WorkflowToolRefused.make({ ...failed, retryable: true })

type McpTarget = Extract<AutomationToolNode["target"], { type: "mcp" }>
type ToolCredential = Pick<WorkflowToolRequest, "vault_id" | "credential_id">

const unavailable = refusal(
	"tool_unavailable",
	"The MCP tool list could not be read with this credential.",
)
const missing = refusal("tool_not_found", "The selected MCP tool is unavailable.")
const oversized = (limit: number) =>
	refusal("tool_result_too_large", `The tool result exceeds ${limit / 1024} KiB.`)

export const readAutomationToolCatalog = (harness: Pick<SessionHostShape, "mcpList">) =>
	Effect.fn(function* (credential: ToolCredential, url: string, callId: string) {
		const listing = yield* harnessCall(
			harness.mcpList(
				credential.vault_id,
				credential.credential_id,
				callId,
				url,
				MAX_TOOL_LIST_BYTES,
				`${callId}/list`,
			),
		).pipe(Effect.mapError(() => networkFailure))
		const catalog = Option.getOrUndefined(decodeTools(listing))
		return catalog?.ok === true ? (catalog.tools ?? []) : yield* Effect.fail(unavailable)
	})

export const AutomationToolCatalog = Context.Reference<ReturnType<
	typeof readAutomationToolCatalog
> | null>("@checkfu/api/AutomationToolCatalog", { defaultValue: () => null })

export const AutomationToolCatalogLive = Layer.effect(
	AutomationToolCatalog,
	Effect.map(Cloudflare.Workers.bindWorker(SessionHostWorker), readAutomationToolCatalog),
)

type McpStep = { node: string; credential: ToolCredential; target: McpTarget; scriptTool?: string }
const catalogProblem = ({ node, scriptTool }: McpStep, message: string) => ({
	node,
	problem: scriptTool === undefined ? message : `${scriptTool}: ${message}`,
})

export const automationMcpTools = (graph: AutomationGraph): ReadonlyArray<McpStep> =>
	Object.entries(graph.nodes).flatMap<McpStep>(([node, step]) => {
		const tool = step.type === "each" ? step.do : step
		const candidate = (
			credential: ToolCredential & { target: AutomationToolNode["target"] },
			scriptTool?: string,
		) => {
			const { target } = credential
			const url = resolveWorkflowToolUrl(target.url, graph.connections)
			return target.type === "mcp" && url !== undefined
				? [
						{
							node,
							credential,
							target: { ...target, url },
							...(scriptTool === undefined ? {} : { scriptTool }),
						},
					]
				: []
		}
		if (tool.type === "code") {
			return Object.entries(tool.tools ?? {}).flatMap(([name, credential]) =>
				candidate(credential, name),
			)
		}
		return tool.type === "tool" ? candidate(tool) : []
	})

export const checkAutomationMcpTools = Effect.fn(function* (
	tools: ReadonlyArray<McpStep>,
	list: NonNullable<typeof AutomationToolCatalog.Service>,
	random: SecureRandom.SecureRandom["Service"],
) {
	const groups = new Map<string, [McpStep, ...Array<McpStep>]>()
	for (const tool of tools) {
		const key = JSON.stringify([
			tool.credential.vault_id,
			tool.credential.credential_id,
			tool.target.url,
		])
		const existing = groups.get(key)
		if (existing === undefined) {
			groups.set(key, [tool])
		} else {
			existing.push(tool)
		}
	}
	const problems = yield* Effect.forEach(
		groups.values(),
		(group) =>
			Effect.gen(function* () {
				const [first] = group
				const url = parsePublicHttpsWebhookUrl(first.target.url)
				if (url === null) {
					return group.map((tool) => catalogProblem(tool, "Use a public HTTPS URL for the tool."))
				}
				const catalog = yield* list(
					first.credential,
					url,
					`workflow-tool-check/${yield* random.uuidV4()}`,
				).pipe(
					Effect.timeoutOption("5 seconds"),
					Effect.catchTag("WorkflowToolRefused", () => Effect.succeedNone),
				)
				if (Option.isNone(catalog)) {
					return group.map((tool) => catalogProblem(tool, unavailable.message))
				}
				const names = new Set(catalog.value.map(({ name }) => name))
				return group.flatMap((tool) =>
					names.has(tool.target.name) ? [] : [catalogProblem(tool, missing.message)],
				)
			}),
		{ concurrency: 8 },
	)
	return { checked: tools.length, problems: problems.flat() }
})

export const makeAutomationTool = (
	harness: Pick<SessionHostShape, "mcpList" | "mcpCall" | "apiCall" | "apiCallWithFixedHeaders">,
	hasCredential: WorkspaceCredentialCheck,
	legacyOutputLimit = MAX_AUTOMATION_TOOL_OUTPUT_BYTES,
) => {
	const list = readAutomationToolCatalog(harness)
	const callMcp = Effect.fn(function* (
		request: WorkflowToolRequest,
		url: string,
		callId: string,
		name: string,
	) {
		const catalog = yield* list(request, url, callId)
		const tool = catalog.find((descriptor) => descriptor.name === name)
		if (tool === undefined) {
			return yield* Effect.fail(missing)
		}
		const call = (continuation?: McpContinuation) =>
			harnessCall(
				harness.mcpCall(
					request.vault_id,
					request.credential_id,
					callId,
					url,
					tool,
					request.arguments,
					callId,
					undefined,
					undefined,
					undefined,
					continuation,
				),
			).pipe(
				Effect.mapBoth({
					onFailure: () => workflowToolOutcomeUnconfirmed,
					onSuccess: (response) => Option.getOrUndefined(decodeToolCall(response)),
				}),
			)
		const first = yield* call()
		// No person answers a workflow step, so a server's request for input is declined.
		const answer =
			first?.ok === false && first.kind === "input_required"
				? yield* call(declineInput(first))
				: first
		if (
			answer === undefined ||
			(answer.ok === false && answer.kind !== "input_required" && answer.unconfirmed === true)
		) {
			return yield* Effect.fail(workflowToolOutcomeUnconfirmed)
		}
		if (!answer.ok || answer.isError) {
			return yield* Effect.fail(failed)
		}
		return answer.structuredContent ?? answer.content
	})
	const callOpenApi = Effect.fn(function* (
		request: WorkflowToolRequest,
		url: string,
		callId: string,
		outputLimit: number,
	) {
		if (request.target.type !== "openapi") {
			return yield* Effect.fail(failed)
		}
		const built = yield* buildAutomationOpenApiRequest(
			request.target.operation,
			request.arguments,
			url,
		)
		const response = yield* harnessCall(
			Effect.suspend(() =>
				built.fixedHeaders.length === 0
					? harness.apiCall(
							request.vault_id,
							request.credential_id,
							built.request,
							callId,
							undefined,
							outputLimit,
						)
					: (harness.apiCallWithFixedHeaders?.(
							request.vault_id,
							request.credential_id,
							built.request,
							built.fixedHeaders,
							callId,
							outputLimit,
						) ?? Effect.fail(networkFailure)),
			),
		).pipe(Effect.mapError(() => networkFailure))
		if (schemaChild(response, "_tag") === fixedHeaderRefused._tag) {
			return yield* Effect.fail(
				refusal(
					"tool_fixed_header_refused",
					"The required OpenAPI headers cannot be sent with this credential.",
				),
			)
		}
		const answer = Option.getOrUndefined(decodeOpenApi(response))
		if (answer?.ok !== true) {
			return yield* Effect.fail(answer?.too_large === true ? oversized(outputLimit) : failed)
		}
		if (answer.status < 200 || answer.status >= 300) {
			return yield* Effect.fail(
				WorkflowToolRefused.make({
					error_type: "tool_status_refused",
					message: `The operation returned HTTP ${answer.status}.`,
					unrecoverable: false,
					http_status: answer.status,
				}),
			)
		}
		return {
			status: answer.status,
			body: Option.getOrElse(parseJson(answer.body), () => answer.body),
		}
	})
	return WorkflowTool.of({
		call: Effect.fn(function* ({ call_id, workspace_id, request, large_outputs }) {
			const outputLimit =
				large_outputs === true ? MAX_AUTOMATION_STORED_OUTPUT_BYTES : legacyOutputLimit
			const url = parsePublicHttpsWebhookUrl(request.target.url)
			if (url === null) {
				return yield* Effect.fail(
					refusal("tool_url_refused", "Use a public HTTPS URL for the tool."),
				)
			}
			if (!toolInputFits(request.arguments)) {
				return yield* Effect.fail(oversizedInput)
			}
			if (!(yield* hasCredential(workspace_id, request))) {
				return yield* Effect.fail(
					refusal("tool_credential_unavailable", "Choose an available workspace vault credential."),
				)
			}
			const output = yield* request.target.type === "mcp"
				? callMcp(request, url, call_id, request.target.name)
				: callOpenApi(request, url, call_id, outputLimit)
			if (utf8.encode(JSON.stringify(output)).length > outputLimit) {
				return yield* Effect.fail(oversized(outputLimit))
			}
			return { output }
		}),
	})
}

export const AutomationToolLive = WorkflowTool.toLayer(
	Effect.gen(function* () {
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return makeAutomationTool(harness, yield* makeWorkspaceCredentialCheck)
	}),
)
