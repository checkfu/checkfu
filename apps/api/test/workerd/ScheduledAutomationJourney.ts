import { Checkfu } from "@checkfu/sdk"
import { expect } from "vitest"
import { automationCron, upcomingAutomationFiring } from "./AutomationTriggerFixtures.ts"
import type { FakeOpenAIAction, FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import { historyMessages, piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_API_KEY, sleep, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

interface ScheduleRequest {
	readonly name: string
	readonly agentId: string
	readonly environmentId: string
	readonly prompt: string
	readonly expression: string
	readonly fileId: string
	readonly memoryId: string
	readonly credentialId: string
}

export const automationBody = ({
	name,
	agentId,
	environmentId,
	prompt,
	expression,
	fileId,
	memoryId,
	credentialId,
}: ScheduleRequest) =>
	({
		name,
		agent: { type: "agent", id: agentId, version: 1 },
		environment_id: environmentId,
		initial_events: [userMessage(prompt)],
		schedule: { type: "cron", expression, timezone: "UTC" },
		resources: [
			{ type: "file", file_id: fileId },
			{ type: "memory_store", memory_store_id: memoryId },
		],
		mcp_server_credentials: [{ mcp_server_name: "docs", credential_id: credentialId }],
	}) as const

interface AutomationContextEdit {
	readonly message: string
	readonly credentialId: string
	readonly vaultId: string
}

export const automationContextEdit = ({
	message,
	credentialId,
	vaultId,
}: AutomationContextEdit) => ({
	initial_events: [userMessage(message)],
	mcp_server_credentials: [{ mcp_server_name: "docs", credential_id: credentialId }],
	vault_ids: [vaultId],
})

interface QueuedRun {
	readonly id: string
	readonly run: number
	readonly session_id: string | null
}

export interface ScheduleDriver {
	readonly upload: (filename: string, text: string, agentId: string) => Promise<string>
	readonly create: (input: ScheduleRequest) => Promise<string>
	readonly edit: (id: string, revision: number, change: AutomationContextEdit) => Promise<void>
	readonly run: (id: string) => Promise<QueuedRun>
	readonly openRun?: (
		automationId: string,
		sessionId: string,
		trigger: string,
		reply: string,
	) => Promise<void>
}

export async function scheduledAutomationJourney({
	baseUrl,
	environmentId,
	model,
	workerLogs,
	driver: supplied,
}: {
	readonly baseUrl: string
	readonly environmentId: string
	readonly model: FakeOpenAIResponsesServer
	readonly workerLogs: ReadonlyArray<string>
	readonly driver?: ScheduleDriver
}) {
	const {
		apiJson,
		createResource,
		waitForSession,
		fileBytes,
		listAllEvents,
		storedMemories,
		uploadFile,
	} = piSessionHelpers({
		baseUrl: () => baseUrl,
		environmentId: () => environmentId,
		agentId: () => "",
	})
	const driver: ScheduleDriver = supplied ?? {
		upload: async (filename, source) => {
			const response = await uploadFile(`filename=${filename}`, new TextEncoder().encode(source))
			expect(response.status, await response.clone().text()).toBe(201)
			return ((await response.json()) as { readonly id: string }).id
		},
		create: async (input) => {
			const opened = await apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": "scheduled-source-context" },
				body: automationBody(input),
			})
			expect([201, 202], JSON.stringify(opened.body)).toContain(opened.status)
			return opened.body.id
		},
		edit: async (id, revision, change) => {
			const changed = await apiJson(`/v1/automations/${id}`, {
				method: "POST",
				body: { revision, ...automationContextEdit(change) },
			})
			expect([200, 202], JSON.stringify(changed.body)).toContain(changed.status)
		},
		run: async (id) => {
			const queued = await apiJson<QueuedRun>(`/v1/automations/${id}/run`, {
				method: "POST",
				headers: { "idempotency-key": "follow-up-source-context" },
			})
			expect(queued.status, JSON.stringify(queued.body)).toBe(201)
			return queued.body
		},
	}
	const token = "tok_scheduled_mcp_secret"
	const replacementToken = "tok_follow_up_mcp_secret"
	const mcp = await startFakeMcpServer([token, replacementToken], { modern: true })
	let automationId: string | undefined
	try {
		const store = await createResource<{ readonly id: string }>("/v1/memory_stores", {
			name: "Scheduled notes",
		})
		const vault = await createResource<{ readonly id: string }>("/v1/vaults", {
			display_name: "Scheduled access",
		})
		const createDocsCredential = (vaultId: string, display_name: string, key: string) =>
			createResource<{ readonly id: string }>(`/v1/vaults/${vaultId}/credentials`, {
				display_name,
				auth: {
					type: "static_secret",
					scope: { match: "exact", targets: [mcp.url] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					token: key,
				},
			})
		const credential = await createDocsCredential(vault.id, "Scheduled documents", token)
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Scheduled source reviewer",
			model: TEST_MODEL,
			mcp_servers: [{ type: "url", name: "docs", url: mcp.url }],
			tools: [
				{
					type: "mcp_toolset",
					mcp_server_name: "docs",
					default_config: { permission_policy: { type: "always_allow" } },
				},
			],
		})
		const prompt = "Review the scheduled source, record a note and consult docs."
		const laterPrompt =
			"Read the original source and the earlier review, then save a follow-up note and consult docs."
		const firstNote = "Verified the mounted source."
		const laterNote = "Verified the earlier review and unchanged source. Café 🧪"
		const steps: ReadonlyArray<FakeOpenAIAction> = [
			{
				kind: "tool_call",
				name: "read",
				arguments: { path: "/mnt/session/uploads/source.ts" },
			},
			{
				kind: "tool_call",
				name: "write",
				arguments: { path: "/mnt/session/uploads/source.ts", content: "corrupted" },
			},
			{
				kind: "tool_call",
				name: "read",
				arguments: { path: "/mnt/session/uploads/source.ts" },
			},
			{
				kind: "tool_call",
				name: "write",
				arguments: {
					path: "/mnt/memory/scheduled-notes/review.md",
					content: firstNote,
				},
			},
			{
				kind: "tool_call",
				name: "tool_search",
				arguments: { query: "docs echo" },
			},
			{
				kind: "tool_call",
				name: "codemode",
				arguments: {
					code: 'return await tools.mcp__docs__echo({ text: "scheduled-review" });',
				},
			},
		]
		const laterSteps: ReadonlyArray<FakeOpenAIAction> = [
			{
				kind: "tool_call",
				name: "read",
				arguments: { path: "/mnt/session/uploads/source.ts" },
			},
			{
				kind: "tool_call",
				name: "read",
				arguments: { path: "/mnt/memory/scheduled-notes/review.md" },
			},
			{
				kind: "tool_call",
				name: "write",
				arguments: { path: "/mnt/memory/scheduled-notes/review.md", content: laterNote },
			},
			{
				kind: "tool_call",
				name: "tool_search",
				arguments: { query: "docs echo" },
			},
			{
				kind: "tool_call",
				name: "codemode",
				arguments: {
					code: 'return await tools.mcp__docs__echo({ text: "follow-up-review" });',
				},
			},
		]
		model.setHandler((request) => {
			const actions =
				request.lastUserText === prompt
					? steps
					: request.lastUserText === laterPrompt
						? laterSteps
						: undefined
			return actions === undefined
				? { kind: "reply", text: "Unexpected scheduled input" }
				: (actions[request.toolOutputs.length] ?? {
						kind: "reply",
						text: request.toolOutputs.join(" | "),
					})
		})
		const filename = "source.ts"
		const source = "export const answer = 42\n// café\n"
		const fileId = await driver.upload(filename, source, agent.id)
		const firing = upcomingAutomationFiring()
		automationId = await driver.create({
			name: "Scheduled source review",
			agentId: agent.id,
			environmentId,
			prompt,
			expression: automationCron(firing),
			fileId,
			memoryId: store.id,
			credentialId: credential.id,
		})
		const owner = new Checkfu({ baseURL: baseUrl, apiKey: TEST_API_KEY })
		try {
			let runs = await owner.automations.runs.list(automationId)
			const deadline = Date.now() + 130_000
			while (runs.data[0]?.status !== "started" && Date.now() < deadline) {
				await sleep(150)
				runs = await owner.automations.runs.list(automationId)
			}
			expect(runs.data).toHaveLength(1)
			const run = runs.data[0]
			expect(run).toMatchObject({
				status: "started",
				trigger: { type: "schedule", scheduled_at: firing.toISOString() },
				agent: { id: agent.id, version: 1 },
			})
			if (run === undefined || run.session_id === null) {
				throw new Error("The scheduled firing did not admit a session")
			}
			await waitForSession(
				run.session_id,
				(session) => session.status === "idle" && session.turn === 1,
				30_000,
			)
			const session = await owner.sessions.retrieve(run.session_id)
			expect(session.mcp_server_credentials).toEqual([
				{ mcp_server_name: "docs", credential_id: credential.id, vault_id: vault.id },
			])
			expect(session.resources).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ type: "file", file_id: fileId }),
					expect.objectContaining({ type: "memory_store", memory_store_id: store.id }),
				]),
			)
			await driver.openRun?.(automationId, run.session_id, "Scheduled for", "echo:scheduled-review")
			const events = await listAllEvents(run.session_id)
			const end = events.find((event) => event.type === "session.status_idle" && event.turn === 1)
			expect(end?.stop_reason).toMatchObject({ type: "end_turn" })
			const completed = await owner.automations.runs.retrieve(automationId, run.run)
			expect(completed.first_turn).toMatchObject({
				status: "completed",
				stop_reason: "end_turn",
				event_seq: end?.seq,
			})
			const reply = events.filter((event) => event.type === "agent.message").at(-1)
				?.content?.[0]?.text
			expect(reply).toContain("export const answer = 42")
			expect(reply).toContain("read-only mount")
			expect(reply).toContain("echo:scheduled-review")
			expect(await fileBytes(fileId)).toEqual(Buffer.from(source))
			expect(await storedMemories(store.id)).toEqual({ "/review.md": firstNote })
			expect(mcp.calls.map((call) => [call.tool, call.arguments, call.token])).toEqual([
				["echo", { text: "scheduled-review" }, token],
			])
			expect(JSON.stringify([session, events, workerLogs])).not.toContain(token)

			const replacementVault = await createResource<{ readonly id: string }>("/v1/vaults", {
				display_name: "Follow-up access",
			})
			const replacement = await createDocsCredential(
				replacementVault.id,
				"Follow-up documents",
				replacementToken,
			)
			const saved = await owner.automations.retrieve(automationId)
			await driver.edit(automationId, saved.revision, {
				message: laterPrompt,
				credentialId: replacement.id,
				vaultId: replacementVault.id,
			})
			const queued = await driver.run(automationId)
			expect(queued.run).toBe(run.run + 1)
			expect(queued.id).not.toBe(run.id)
			expect(queued.session_id).not.toBe(run.session_id)
			const queuedSession = queued.session_id
			if (queuedSession === null) {
				throw new Error("The manual run of a single-agent automation did not name its session")
			}
			await waitForSession(
				queuedSession,
				(value) => value.status === "idle" && value.turn === 1,
				30_000,
			)
			const later = await owner.automations.runs.retrieve(automationId, queued.run)
			expect(later).toMatchObject({
				id: queued.id,
				status: "started",
				trigger: { type: "manual" },
				session_id: queued.session_id,
			})
			expect(await owner.automations.runs.retrieve(automationId, run.run)).toEqual(completed)
			expect((await owner.automations.runs.list(automationId)).data).toHaveLength(2)
			const laterSession = await owner.sessions.retrieve(queuedSession)
			expect(laterSession.agent).toEqual(session.agent)
			expect(laterSession.resources).toHaveLength(session.resources.length)
			for (const [index, mount] of laterSession.resources.entries()) {
				const previous = session.resources[index]
				if (previous === undefined) {
					throw new Error("The later run has an unexpected mount")
				}
				expect(session.resources.map(({ id }) => id)).not.toContain(mount.id)
				expect(mount).toEqual({
					...previous,
					id: mount.id,
					created_at: mount.created_at,
					updated_at: mount.updated_at,
				})
			}
			expect(laterSession.mcp_server_credentials).toEqual([
				{ mcp_server_name: "docs", credential_id: replacement.id, vault_id: replacementVault.id },
			])
			expect((await owner.sessions.retrieve(run.session_id)).mcp_server_credentials).toEqual(
				session.mcp_server_credentials,
			)
			const laterEvents = await listAllEvents(queuedSession)
			expect(laterEvents.filter((event) => event.type === "user.message")).toEqual([
				expect.objectContaining({ content: [{ type: "text", text: laterPrompt }] }),
			])
			const laterReply = laterEvents.filter((event) => event.type === "agent.message").at(-1)
				?.content?.[0]?.text
			expect(laterReply).toContain(source.trimEnd())
			expect(laterReply).toContain(firstNote)
			expect(laterReply).toContain("echo:follow-up-review")
			await driver.openRun?.(automationId, queuedSession, "On request", "echo:follow-up-review")
			expect(historyMessages(await listAllEvents(run.session_id))).toEqual(historyMessages(events))
			expect(await fileBytes(fileId)).toEqual(Buffer.from(source))
			expect(await storedMemories(store.id)).toEqual({ "/review.md": laterNote })
			expect(mcp.calls.map((call) => [call.tool, call.arguments, call.token])).toEqual([
				["echo", { text: "scheduled-review" }, token],
				["echo", { text: "follow-up-review" }, replacementToken],
			])
			const visible = JSON.stringify([laterSession, laterEvents, workerLogs])
			expect(visible).not.toContain(token)
			expect(visible).not.toContain(replacementToken)
		} finally {
			await owner.close()
		}
	} finally {
		try {
			if (automationId !== undefined) {
				const current = await apiJson<{ readonly revision: number }>(
					`/v1/automations/${automationId}`,
				)
				const archived = await apiJson(
					`/v1/automations/${automationId}/archive?revision=${current.body.revision}`,
					{ method: "POST" },
				)
				expect([200, 202]).toContain(archived.status)
			}
		} finally {
			await mcp.close()
		}
	}
}
