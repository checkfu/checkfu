import type { JsonAutomation } from "@checkfu/sdk/client"
import { expect, it } from "vitest"
import { agentProjectFiles, automationProjectFiles, parseProjectDocument } from "../src/Document.ts"

const automation = {
	id: "auto_1",
	type: "automation",
	metadata: { team: "0123" },
	start: "ask",
	nodes: {
		ask: {
			type: "tool",
			target: { type: "mcp", url: "https://steps.office.localdomain/mcp", name: "echo" },
			vault_id: "vlt_tools",
			credential_id: "cred_saved",
			arguments: {},
			then: { out: "done", error: "done" },
		},
		done: { type: "end", result: "ok: yes" },
	},
	connections: { tools: "https://mcp.office.localdomain/mcp" },
	polling: { url: "https://poll.office.localdomain/feed", every_seconds: 300 },
	name: "Office report",
	description: "Every weekday.\nBefore nine.",
	agent: { id: "agent_1", version: 2 },
	environment_id: "env_1",
	initial_events: [{ type: "user.message", content: [{ type: "text", text: "Report." }] }],
	schedule: null,
	status: "active",
	pause_reason: null,
	resources: [],
	vault_ids: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	custom_tools: "refuse",
	approvals: "refuse",
	run_count: 0,
	last_run_at: null,
	upcoming_runs_at: [],
	revision: 1,
	created_at: "2026-01-05T12:00:00.000Z",
	updated_at: "2026-01-05T12:00:00.000Z",
	archived_at: null,
} satisfies JsonAutomation

it("exports a saved automation with the addresses it holds", async () => {
	const { files, definitionFile } = await automationProjectFiles(automation, "https://api.test")
	const { type, body } = parseProjectDocument(files[definitionFile] ?? "", "mapping")
	expect(type).toBe("automation")
	expect(body).toEqual({
		name: automation.name,
		description: automation.description,
		agent: { type: "agent", ...automation.agent },
		environment_id: automation.environment_id,
		initial_events: automation.initial_events,
		schedule: null,
		metadata: automation.metadata,
		start: automation.start,
		nodes: automation.nodes,
		connections: automation.connections,
		polling: automation.polling,
	})
})

it("exports a saved agent with the addresses it holds", async () => {
	const url = "https://tools.office.localdomain/ask"
	const { files, definitionFile } = await agentProjectFiles(
		{
			id: "agent_1",
			name: "Office",
			model: "gpt-4o-mini",
			tools: [
				{
					type: "custom",
					name: "ask_office",
					description: "Asks the office.",
					input_schema: { type: "object" },
					url,
				},
			],
		},
		"https://api.test",
	)
	expect(parseProjectDocument(files[definitionFile] ?? "", "markdown").body).toMatchObject({
		tools: [{ name: "ask_office", url }],
	})
})
