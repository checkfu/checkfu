import { truncateText } from "@checkfu/domain/Session/TextBounds"
import type { ProviderRuntimeConfig } from "@checkfu/pi-providers/catalog"
import { createProviderModels, modelPriceEvidence } from "@checkfu/pi-providers/runtime"
import { MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH } from "@checkfu/sdk/CustomHarness"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { recordModelRequests } from "../Pi/PiModelUsage.ts"
import { toolParameters } from "../Workspace/WorkspaceTools.ts"
import type { WorkspaceTool } from "../Workspace/WorkspaceTools.ts"
import type { resolveCustomManagedModel } from "./AgentHarnessAdmission.ts"
import type { HarnessToolHost } from "./HarnessTools.ts"
import type { HarnessTurnRequest } from "./TurnContract.ts"
import type { ProviderUsageRecorder } from "./ProviderUsageReceipts.ts"
import { toolError } from "./ToolActions.ts"
import type { ManagedToolResult, makeHarnessToolActions } from "./ToolActions.ts"

const Prompt = Schema.Struct({ prompt: Schema.String.check(Schema.isMinLength(1)) })
const readPrompt = Schema.decodeUnknownOption(Prompt, { onExcessProperty: "error" })
const declaration: WorkspaceTool = {
	name: "checkfu_generate_text",
	description: "Generate text using the model selected for this Checkfu Session.",
	parameters: toolParameters(Prompt),
}

export const withCustomModelTool = (options: {
	readonly tools: HarnessToolHost
	readonly actions: Pick<ReturnType<typeof makeHarnessToolActions>, "invoke">
	readonly config: ProviderRuntimeConfig
	readonly selection: NonNullable<ReturnType<typeof resolveCustomManagedModel>>
	readonly session: string
	readonly receipts: ProviderUsageRecorder
}): HarnessToolHost => {
	const { tools, actions, config, selection, session, receipts } = options
	const models = createProviderModels(config)
	const model = models.getModel(selection.provider, selection.id)
	const generate = async (
		request: HarnessTurnRequest,
		arguments_: Schema.JsonObject,
		active: AbortSignal,
	): Promise<ManagedToolResult> => {
		const input = readPrompt(arguments_)
		if (Option.isNone(input)) {
			return toolError("This tool accepts one nonempty prompt.")
		}
		if (model === undefined || (await models.checkAuth(selection.provider)) === undefined) {
			return toolError("Configure deployment credentials for the selected model.")
		}
		const recorded = recordModelRequests(
			models,
			session,
			() => request.turn,
			(model) => modelPriceEvidence(config, model),
			receipts,
		)
		const response = await recorded.completeSimple(
			model,
			{ messages: [{ role: "user", content: input.value.prompt, timestamp: Date.now() }] },
			{ signal: AbortSignal.any([active, AbortSignal.timeout(60_000)]), maxTokens: 1024 },
		)
		if (response.stopReason !== "stop" && response.stopReason !== "length") {
			return toolError("The selected model did not complete the request.")
		}
		const fullText = response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("")
		if (fullText === "") {
			return toolError("The selected model returned no text.")
		}
		const text = truncateText(fullText, MAX_CUSTOM_HARNESS_TOOL_RESULT_LENGTH)
		return {
			content: [{ type: "text", text }],
			isError: false,
			...(response.stopReason === "length" || text !== fullText ? { truncated: true } : {}),
		}
	}
	return {
		list: async (request, signal) => [
			...(await tools.list(request, signal)).filter(({ name }) => name !== declaration.name),
			declaration,
		],
		call: (request, call, signal) =>
			call.name === declaration.name
				? actions.invoke(
						request,
						call,
						{
							name: declaration.name,
							server: "",
							awaits: null,
							workspace: true,
							execute: (arguments_, active) => generate(request, arguments_, active),
						},
						signal,
					)
				: tools.call(request, call, signal),
	}
}
