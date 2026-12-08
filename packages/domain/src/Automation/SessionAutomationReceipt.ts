import * as Domain from "@alchemy.run/domain"
import { SESSION_AUTOMATION_MCP_SERVER } from "@checkfu/sdk/Schemas"
import type { AutomationId } from "./Automation.id.ts"
import { AgentMcpToolResult, AgentMcpToolUse } from "../Session/RecordToolCall.command.ts"

export const sessionAutomationToolUse = (id: AutomationId, name: string) =>
	new AgentMcpToolUse({
		tool_use_id: id,
		mcp_server_name: SESSION_AUTOMATION_MCP_SERVER.name,
		name: "create_follow_up",
		input: { name },
	})

export const sessionAutomationToolResult = (id: AutomationId) =>
	new AgentMcpToolResult({
		tool_use_id: id,
		content: [{ type: "text", text: id }],
		is_error: false,
	})

export class SessionAutomationReceiptConfirmed extends Domain.Event(
	"automation.session_receipt_confirmed",
) {}
