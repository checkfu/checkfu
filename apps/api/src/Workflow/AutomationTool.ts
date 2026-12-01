import { WorkflowTool, WorkflowToolRefused } from "@checkfu/domain/Automation/WorkflowTool.external"
import type { WorkflowToolRequest } from "@checkfu/domain/Automation/WorkflowTool.external"
import {
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	MAX_AUTOMATION_TOOL_OUTPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { harnessCall } from "../HarnessCall.ts"
import { ApiAnswer } from "../OpenApi/OpenApiCall.ts"
import { buildRequest } from "../OpenApi/OpenApiRequest.ts"
import { PiHarnessWorker } from "../Pi/PiHarness.ts"
import type { PiHarnessShape } from "../Pi/PiHarness.ts"
import { MAX_TOOL_LIST_BYTES } from "../Pi/PiMcp.ts"
import { McpCallOutcome, McpListOutcome } from "../Pi/PiMcpTypes.ts"

const utf8 = new TextEncoder()
const decodeTools = Schema.decodeUnknownOption(McpListOutcome)
const decodeToolCall = Schema.decodeUnknownOption(McpCallOutcome)
const decodeOpenApi = Schema.decodeUnknownOption(ApiAnswer)
const parseJson = Schema.decodeOption(Schema.fromJsonString(Schema.Json))

const refusal = (error_type: string, message: string) =>
	WorkflowToolRefused.make({ error_type, message, unrecoverable: false })
const failed = refusal(
	"tool_failed",
	"The tool call did not complete. Check the tool before retrying.",
)

export const makeAutomationTool = (
	harness: Pick<PiHarnessShape, "mcpList" | "mcpCall" | "apiCall">,
) => {
	const callMcp = Effect.fn(function* (
		request: WorkflowToolRequest,
		url: string,
		callId: string,
		name: string,
	) {
		const listing = yield* harnessCall(
			harness.mcpList(
				request.vault_id,
				request.credential_id,
				callId,
				url,
				MAX_TOOL_LIST_BYTES,
				`${callId}/list`,
			),
		).pipe(Effect.mapError(() => failed))
		const catalog = Option.getOrUndefined(decodeTools(listing))
		if (catalog?.ok !== true) {
			return yield* Effect.fail(
				refusal("tool_unavailable", "The MCP tool list could not be read with this credential."),
			)
		}
		const tool = catalog.tools?.find((descriptor) => descriptor.name === name)
		if (tool === undefined) {
			return yield* Effect.fail(refusal("tool_not_found", "The selected MCP tool is unavailable."))
		}
		const response = yield* harnessCall(
			harness.mcpCall(
				request.vault_id,
				request.credential_id,
				callId,
				url,
				tool,
				request.arguments,
				callId,
			),
		).pipe(Effect.mapError(() => failed))
		const answer = Option.getOrUndefined(decodeToolCall(response))
		if (answer?.ok !== true || answer.isError) {
			return yield* Effect.fail(failed)
		}
		return answer.structuredContent ?? answer.content
	})
	const callOpenApi = Effect.fn(function* (
		request: WorkflowToolRequest,
		url: string,
		callId: string,
	) {
		if (request.target.type !== "openapi") {
			return yield* Effect.fail(failed)
		}
		const built = yield* buildRequest(request.target.operation, request.arguments, url).pipe(
			Effect.mapError(() =>
				refusal("tool_arguments_invalid", "The arguments do not fit this OpenAPI operation."),
			),
		)
		const response = yield* harnessCall(
			harness.apiCall(request.vault_id, request.credential_id, built, callId),
		).pipe(Effect.mapError(() => failed))
		const answer = Option.getOrUndefined(decodeOpenApi(response))
		if (answer?.ok !== true) {
			return yield* Effect.fail(failed)
		}
		if (answer.status < 200 || answer.status >= 300) {
			return yield* Effect.fail(
				refusal("tool_status_refused", `The operation returned HTTP ${answer.status}.`),
			)
		}
		return {
			status: answer.status,
			body: Option.getOrElse(parseJson(answer.body), () => answer.body),
		}
	})
	return WorkflowTool.of({
		call: Effect.fn(function* ({ call_id, request }) {
			const url = parsePublicHttpsWebhookUrl(request.target.url)
			if (url === null) {
				return yield* Effect.fail(
					refusal("tool_url_refused", "Use a public HTTPS URL for the tool."),
				)
			}
			if (
				utf8.encode(JSON.stringify(request.arguments)).length > MAX_AUTOMATION_DECISION_INPUT_BYTES
			) {
				return yield* Effect.fail(
					refusal("tool_input_too_large", "The tool arguments exceed 64 KiB."),
				)
			}
			const output = yield* request.target.type === "mcp"
				? callMcp(request, url, call_id, request.target.name)
				: callOpenApi(request, url, call_id)
			if (utf8.encode(JSON.stringify(output)).length > MAX_AUTOMATION_TOOL_OUTPUT_BYTES) {
				return yield* Effect.fail(
					refusal("tool_result_too_large", "The tool result exceeds 2 KiB."),
				)
			}
			return { output }
		}),
	})
}

export const AutomationToolLive = WorkflowTool.toLayer(
	Effect.map(Cloudflare.Workers.bindWorker(PiHarnessWorker), makeAutomationTool),
)
