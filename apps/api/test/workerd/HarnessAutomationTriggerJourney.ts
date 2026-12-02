import type { AutomationResource, AutomationRunResource, SessionResource } from "@checkfu/sdk/Api"
import type { AgentHarness } from "@checkfu/sdk/Schemas"
import type { TestContext } from "vitest"
import {
	automationCron,
	signedWebhookHeaders,
	upcomingAutomationFiring,
} from "./AutomationTriggerFixtures.ts"
import {
	automationTriggerPrompt,
	automationTriggerReply,
	createHandoffAutomation,
	productJourneyEnvironment,
	productJourneyFileText,
} from "./HarnessProductJourney.ts"
import type { piSessionHelpers } from "./PiSessionStack.ts"
import { userMessage } from "./WorkerdStack.ts"

type Run = typeof AutomationRunResource.Encoded
type Automation = typeof AutomationResource.Encoded
type Session = typeof SessionResource.Encoded

export const verifyAutomationTriggers = async (
	{
		createResource,
		apiJson,
		apiFetch,
		pollResourceReady,
		uploadFile,
		listAllEvents,
		fileBytes,
	}: ReturnType<typeof piSessionHelpers>,
	baseUrl: string,
	engine: { readonly harness: AgentHarness; readonly model: string },
	{ expect, signal }: Pick<TestContext, "expect" | "signal">,
) => {
	const agent = await createResource("/v1/agents", { name: "Triggered report agent", ...engine })
	const environment = await createResource(
		"/v1/environments",
		engine.harness === "pi" ? { name: productJourneyEnvironment.name } : productJourneyEnvironment,
	)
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
			initial_events: [userMessage(automationTriggerPrompt)],
			resources: [{ type: "file", file_id: file.id, mount_path: "source.txt" }],
			schedule: { type: "cron", expression: automationCron(firing), timezone: "UTC" },
		},
		`triggered-report-${agent.id}`,
	)
	const path = `/v1/automations/${automationId}`
	try {
		const automation = await pollResourceReady<Automation>(path, undefined, 15_000, signal)
		expect(automation.upcoming_runs_at[0]).toBe(firing.toISOString())
		const updated = await apiJson(`/v1/agents/${agent.id}`, {
			method: "POST",
			body: { name: "New Agent version" },
			signal,
		})
		expect([200, 202], JSON.stringify(updated.body)).toContain(updated.status)
		const latest = await pollResourceReady<{ readonly version: number }>(
			`/v1/agents/${agent.id}?version=2`,
			undefined,
			15_000,
			signal,
		)
		expect(latest.version).toBe(2)
		if (engine.harness === "deepseek") {
			const earlyRun = await apiJson(`${path}/run`, {
				method: "POST",
				headers: { "idempotency-key": `challenge-${agent.id}` },
			})
			expect(earlyRun.status).toBe(201)
		}

		const verifyRun = async (run: Run, ordinal: number) => {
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
				agent: { ...pinnedAgent, harness: engine.harness },
				environment_id: environment.id,
				resources: [expect.objectContaining({ type: "file", file_id: file.id })],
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
				userMessage(automationTriggerPrompt),
			])
			expect(
				events
					.findLast(({ type }) => type === "agent.message")
					?.content?.map(({ text }) => text)
					.join(""),
			).toBe(automationTriggerReply)
			return session.id
		}

		const scheduled = await pollResourceReady<Run>(`${path}/runs/1`, undefined, 120_000, signal)
		expect(scheduled.trigger).toEqual({ type: "schedule", scheduled_at: firing.toISOString() })
		const scheduledSession = await verifyRun(scheduled, 1)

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
			expect(await verifyRun(inbound, 2)).not.toBe(scheduledSession)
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
