import type {
	AgentResource,
	AutomationResource,
	AutomationRunResource,
	SessionResource,
} from "@checkfu/sdk/Api"
import type { CustomHarnessRequest } from "@checkfu/sdk/CustomHarness"
import type { ModelRequestUsage } from "@checkfu/sdk/ModelUsageLedger"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { TestContext } from "vitest"
import {
	automationCron,
	signedWebhookHeaders,
	upcomingAutomationFiring,
} from "./AutomationTriggerFixtures.ts"
import { startFakeMcpServer } from "./FakeMcpServer.ts"
import {
	automationScheduleEcho,
	automationScheduleNote,
	automationTriggerPrompt,
	automationTriggerReply,
	automationWebhookEcho,
	automationWebhookNote,
	automationWebhookPrompt,
	createHandoffAutomation,
	productJourneyEnvironment,
	productJourneyFileText,
	productModels,
} from "./HarnessProductJourney.ts"
import type { piSessionHelpers } from "./PiSessionStack.ts"
import { userMessage } from "./WorkerdStack.ts"

type Run = typeof AutomationRunResource.Encoded
type Automation = typeof AutomationResource.Encoded
type Session = typeof SessionResource.Encoded
type Agent = typeof AgentResource.Encoded

export const verifyAutomationTriggers = async (
	{
		createResource,
		apiJson,
		apiFetch,
		pollResourceReady,
		uploadFile,
		listAllEvents,
		fileBytes,
		storedMemories,
	}: ReturnType<typeof piSessionHelpers>,
	baseUrl: string,
	engine: { readonly harness: AgentHarness; readonly model: string },
	customCalls: ReadonlyArray<CustomHarnessRequest>,
	{ expect, signal, onTestFinished }: Pick<TestContext, "expect" | "signal" | "onTestFinished">,
) => {
	const scheduleToken = "trigger-schedule-credential"
	const webhookToken = "trigger-webhook-credential"
	const mcp = await startFakeMcpServer([scheduleToken, webhookToken], { modern: true })
	onTestFinished(() => mcp.close())
	const createCredential = async (name: string, token: string) => {
		const vault = await createResource("/v1/vaults", { display_name: name })
		const credential = await createResource(`/v1/vaults/${vault.id}/credentials`, {
			display_name: name,
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: [mcp.url] },
				send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				token,
			},
		})
		return { mcp_server_name: "trigger_docs", credential_id: credential.id, vault_id: vault.id }
	}
	const scheduledCredential = await createCredential("Scheduled reports", scheduleToken)
	const webhookCredential = await createCredential("Webhook reports", webhookToken)
	const credentials = ({ vault_id, ...binding }: typeof scheduledCredential) => ({
		vault_ids: [vault_id],
		mcp_server_credentials: [binding],
	})
	const agent = await createResource("/v1/agents", {
		name: "Triggered report agent",
		...engine,
		mcp_servers: [{ type: "url", name: "trigger_docs", url: mcp.url }],
		tools: [
			{
				type: "mcp_toolset",
				mcp_server_name: "trigger_docs",
				default_config: { permission_policy: { type: "always_allow" } },
			},
		],
	})
	const environment = await createResource("/v1/environments", productJourneyEnvironment)
	const memory = await createResource("/v1/memory_stores", { name: "Trigger Notes" })
	const uploaded = await uploadFile(
		"filename=source.txt",
		new TextEncoder().encode(productJourneyFileText),
	)
	expect(uploaded.status, await uploaded.clone().text()).toBe(201)
	const file = (await uploaded.json()) as { readonly id: string }
	const pinnedAgent = { id: agent.id, version: 1 }
	const firing = upcomingAutomationFiring()
	const automationId = await createHandoffAutomation(
		apiJson,
		{
			name: "Triggered report",
			agent: { type: "agent", ...pinnedAgent },
			environment_id: environment.id,
			...credentials(scheduledCredential),
			initial_events: [userMessage(automationTriggerPrompt)],
			resources: [
				{ type: "file", file_id: file.id, mount_path: "source.txt" },
				{ type: "memory_store", memory_store_id: memory.id, access: "read_write" },
			],
			schedule: { type: "cron", expression: automationCron(firing), timezone: "UTC" },
		},
		`triggered-report-${agent.id}`,
	)
	const path = `/v1/automations/${automationId}`
	try {
		const automation = await pollResourceReady<Automation>(path, undefined, 15_000, signal)
		expect(automation.upcoming_runs_at[0]).toBe(firing.toISOString())
		const nextHarness = engine.harness === "pi" ? "codex" : "pi"
		const nextModel = productModels[nextHarness]
		const updated = await apiJson(`/v1/agents/${agent.id}`, {
			method: "POST",
			body: { harness: nextHarness, model: nextModel },
			signal,
		})
		expect([200, 202], JSON.stringify(updated.body)).toContain(updated.status)
		const latest = await pollResourceReady<Agent>(
			`/v1/agents/${agent.id}?version=2`,
			undefined,
			15_000,
			signal,
		)
		expect(latest).toMatchObject({ version: 2, harness: nextHarness, model: { id: nextModel } })

		const verifyRun = async (
			run: Run,
			ordinal: number,
			prompt: string,
			credential: typeof scheduledCredential,
		) => {
			expect(run).toMatchObject({
				automation_id: automationId,
				run: ordinal,
				status: "started",
				agent: pinnedAgent,
				error: null,
			})
			if (run.session_id === null) {
				throw new Error(`The Automation run ${run.id} did not start a Session.`)
			}
			const session = await pollResourceReady<Session>(
				`/v1/sessions/${run.session_id}`,
				undefined,
				30_000,
				signal,
			)
			expect(session).toMatchObject({
				agent: { ...pinnedAgent, harness: engine.harness, model: { id: engine.model } },
				environment_id: environment.id,
				mcp_server_credentials: [credential],
				resources: [
					expect.objectContaining({ type: "file", file_id: file.id }),
					expect.objectContaining({ type: "memory_store", memory_store_id: memory.id }),
				],
			})
			await expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).findLast(({ type }) => type === "session.status_idle")
							?.stop_reason?.type,
					{
						timeout: 90_000,
						message: `Wait for the terminal ${engine.harness} transcript of Automation run ${run.id}`,
					},
				)
				.toBeDefined()
			const events = await listAllEvents(session.id)
			expect(events.filter(({ type }) => type === "session.error")).toEqual([])
			expect(events.findLast(({ type }) => type === "session.status_idle")).toMatchObject({
				stop_reason: { type: "end_turn" },
			})
			expect(events.filter(({ type }) => type === "user.message")).toMatchObject([
				userMessage(prompt),
			])
			expect(
				events
					.findLast(({ type }) => type === "agent.message")
					?.content?.map(({ text }) => text)
					.join(""),
			).toBe(automationTriggerReply)
			if (engine.harness === "custom") {
				const observed = customCalls.filter(({ session_id }) => session_id === session.id)
				expect(observed.map(({ model }) => model)).not.toHaveLength(0)
				expect(new Set(observed.map(({ model }) => model))).toEqual(new Set([engine.model]))
			} else {
				const model = engine.model.replace(/^(?:anthropic|openrouter)\//u, "")
				let observed: ReadonlyArray<string> = []
				try {
					await expect
						.poll(
							async () => {
								const usage = await apiJson<{
									data: ReadonlyArray<typeof ModelRequestUsage.Encoded>
								}>(`/v1/sessions/${session.id}/usage/requests`, { signal })
								expect(usage.status).toBe(200)
								observed = [...new Set(usage.body.data.map((receipt) => receipt.model))]
								return observed
							},
							{ timeout: 15_000 },
						)
						.toEqual([model])
				} catch (error) {
					throw new Error(
						`Expected model ${model} on ${run.trigger.type} run ${run.id}, Session ${session.id}. ` +
							`Last observed receipt models: ${JSON.stringify(observed)}.`,
						{ cause: error },
					)
				}
			}
			expect(JSON.stringify([session, events])).not.toContain(scheduleToken)
			expect(JSON.stringify([session, events])).not.toContain(webhookToken)
			return session.id
		}

		const scheduled = await pollResourceReady<Run>(`${path}/runs/1`, undefined, 120_000, signal)
		expect(scheduled.trigger).toEqual({ type: "schedule", scheduled_at: firing.toISOString() })
		const scheduledSession = await verifyRun(
			scheduled,
			1,
			automationTriggerPrompt,
			scheduledCredential,
		)
		expect(await storedMemories(memory.id)).toEqual({ "/scheduled.md": automationScheduleNote })
		const calls = () => mcp.calls.map(({ tool, arguments: args, token }) => ({ tool, args, token }))
		const scheduledCall = {
			tool: "echo",
			args: { text: automationScheduleEcho },
			token: scheduleToken,
		}
		expect(calls()).toEqual([scheduledCall])
		const edit = await apiJson(path, {
			method: "POST",
			body: {
				revision: automation.revision,
				...credentials(webhookCredential),
				initial_events: [userMessage(automationWebhookPrompt)],
			},
			signal,
		})
		expect([200, 202], JSON.stringify(edit.body)).toContain(edit.status)
		const edited = await pollResourceReady<Automation>(
			path,
			(saved) => saved.revision > automation.revision,
			15_000,
			signal,
		)
		expect(edited).toMatchObject({ agent: pinnedAgent, ...credentials(webhookCredential) })

		const webhook = await createResource<{
			readonly id: string
			readonly path: string
			readonly signing_secret: string
		}>("/v1/inbound_bindings", { type: "webhook", automation_id: automationId })
		try {
			const body = '{ "event": "report" }\n'
			const headers = {
				"content-type": "application/json",
				...signedWebhookHeaders(
					webhook.signing_secret,
					"triggered-report",
					Math.floor(Date.now() / 1000),
					body,
				),
			}
			const post = () => fetch(baseUrl + webhook.path, { method: "POST", body, headers, signal })
			const [accepted, duplicate] = await Promise.all([post(), post()])
			expect(accepted.status, await accepted.clone().text()).toBe(200)
			expect(duplicate.status, await duplicate.clone().text()).toBe(200)
			const delivery = (await accepted.json()) as {
				readonly run_id: string
				readonly session_id: string
			}
			expect(await duplicate.json()).toEqual(delivery)
			const inbound = await pollResourceReady<Run>(
				`/v1/automation_runs/${delivery.run_id}`,
				undefined,
				30_000,
				signal,
			)
			expect(inbound.session_id).toBe(delivery.session_id)
			expect(await verifyRun(inbound, 2, automationWebhookPrompt, webhookCredential)).not.toBe(
				scheduledSession,
			)
			expect(calls()).toEqual([
				scheduledCall,
				{ tool: "echo", args: { text: automationWebhookEcho }, token: webhookToken },
			])
			expect(await storedMemories(memory.id)).toEqual({
				"/scheduled.md": automationScheduleNote,
				"/webhook.md": automationWebhookNote,
			})
			expect((await apiJson(`/v1/sessions/${scheduledSession}`)).body).toMatchObject({
				agent: { ...pinnedAgent, harness: engine.harness },
				mcp_server_credentials: [scheduledCredential],
			})
			const runs = await apiJson<{ readonly data: ReadonlyArray<Run> }>(`${path}/runs`)
			expect(runs.status).toBe(200)
			expect(runs.body.data.map(({ id }) => id).sort()).toEqual([scheduled.id, inbound.id].sort())
			expect(await fileBytes(file.id)).toEqual(Buffer.from(productJourneyFileText))
		} finally {
			expect(
				(await apiFetch(`/v1/inbound_bindings/${webhook.id}`, { method: "DELETE" })).status,
			).toBe(204)
		}
	} finally {
		const latest = await pollResourceReady<Automation>(path)
		const archived = await apiFetch(`${path}/archive?revision=${latest.revision}`, {
			method: "POST",
		})
		expect([200, 202]).toContain(archived.status)
	}
}
