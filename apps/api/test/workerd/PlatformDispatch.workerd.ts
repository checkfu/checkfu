import type { ListAutomationRunsResponse } from "@checkfu/sdk/Api"
import { expect, it } from "vitest"
import { automationWorkflowTestFixture } from "./AutomationWorkflowTestFixture.ts"

it(
	"resumes platform dispatch after a crash between pages without repeating the first runs",
	{ timeout: 540_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const { setup, workflow, createWorkflow, apiJson, worker, start, stop } =
			automationWorkflowTestFixture("AutomationWorkflowRestartFixture")
		try {
			await setup()
			const targets: Array<string> = []
			for (let i = 0; i < 9; i++) {
				targets.push(
					await createWorkflow(
						{
							...workflow("Observe " + String(i), {
								start: "finish",
								nodes: { finish: { type: "end", result: "{{trigger.body.resource.id}}" } },
							}),
							platform_triggers: [{ event: "memory_store.created" }],
						},
						signal,
					),
				)
			}
			const event = await apiJson<{ readonly id: string }>("/v1/memory_stores", {
				method: "POST",
				body: { name: "Pages" },
				signal,
			})
			expect(event.status, JSON.stringify(event.body)).toBe(201)
			const stage = worker().stage
			await worker().crash()
			await start(stage, signal)
			const outcomes = () =>
				Promise.all(
					targets.map(async (id) => {
						const response = await apiJson<ListAutomationRunsResponse>(
							`/v1/automations/${id}/runs`,
							{ signal },
						)
						expect(response.status).toBe(200)
						return response.body.data.map((run) => run.status)
					}),
				)
			await expect.poll(outcomes, { timeout: 60_000 }).toEqual(targets.map(() => ["succeeded"]))
		} finally {
			await stop()
		}
	},
)
