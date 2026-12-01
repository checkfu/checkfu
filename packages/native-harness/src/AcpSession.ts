import { client, PROTOCOL_VERSION } from "@agentclientprotocol/sdk"
import type {
	ContentBlock,
	McpServer,
	NewSessionRequest,
	NewSessionResponse,
	PromptRequest,
	PromptResponse,
	RequestPermissionRequest,
	StopReason,
} from "@agentclientprotocol/sdk"
import { runAcpProcess } from "./AcpProcess.ts"

const MAX_RESPONSE_CHARACTERS = 128 * 1024

interface AcpSessionOptions {
	readonly process: Parameters<typeof runAcpProcess>[0]
	readonly mcpServers: ReadonlyArray<McpServer>
	readonly systemPrompt: string
	readonly prompt: ReadonlyArray<ContentBlock>
	readonly allowTool: (request: RequestPermissionRequest) => boolean
}

export interface AcpSessionResult {
	readonly text: string
	readonly stopReason: StopReason
}

export const runAcpSession = async (options: AcpSessionOptions): Promise<AcpSessionResult> => {
	const { process, mcpServers, prompt, systemPrompt, allowTool } = options
	let promptingSession: string | undefined
	let text = ""
	const app = client()
		.onRequest("session/request_permission", ({ params }) => {
			if (params.sessionId !== promptingSession) {
				return { outcome: { outcome: "cancelled" } }
			}
			const wanted = allowTool(params) ? "allow_once" : "reject_once"
			const option = params.options.find(({ kind }) => kind === wanted)
			return {
				outcome:
					option === undefined
						? { outcome: "cancelled" }
						: { outcome: "selected", optionId: option.optionId },
			}
		})
		.onNotification("session/update", ({ params }) => {
			if (params.sessionId !== promptingSession) {
				return
			}
			const { update } = params
			if (update.sessionUpdate === "tool_call") {
				text = ""
			}
			if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
				text += update.content.text.slice(0, MAX_RESPONSE_CHARACTERS - text.length)
			}
		})

	return runAcpProcess(process, app, async (agent) => {
		const init = await agent.request("initialize", {
			protocolVersion: PROTOCOL_VERSION,
			clientInfo: { name: "checkfu", version: "1" },
		})
		if (init.protocolVersion !== PROTOCOL_VERSION) {
			throw new Error("The ACP engine did not negotiate the supported protocol version.")
		}
		const { sessionId } = await agent.request<NewSessionResponse, NewSessionRequest>(
			"session/new",
			{
				cwd: process.cwd,
				mcpServers: [...mcpServers],
				_meta: { systemPromptOverride: systemPrompt },
			},
		)
		promptingSession = sessionId
		const { stopReason } = await agent.request<PromptResponse, PromptRequest>("session/prompt", {
			sessionId,
			prompt: [...prompt],
		})
		return { text, stopReason }
	})
}
