import { setTimeout as sleep } from "node:timers/promises"
import type {
	AutomationRunQueued,
	AutomationRunResource,
	ListAutomationRunsResponse,
} from "@checkfu/sdk/Api"
import { afterAll, beforeAll, expect, it } from "vitest"
import {
	automationWorkflowTestFixture,
	WORKER_SETUP_TIMEOUT,
} from "./AutomationWorkflowTestFixture.ts"

const DELAY_SECONDS = 600
const CHILD_DELAY_SECONDS = 30
// The run's own alarms finish the graph; the margin covers the recovery tick and a cold start.
const SETTLE_MARGIN_MS = 90_000

const { apiJson, createWorkflow, setup, start, stop, worker, workflow } =
	automationWorkflowTestFixture("AutomationWorkflowRestartFixture")
beforeAll(setup, WORKER_SETUP_TIMEOUT)
afterAll(stop, 30_000)

it(
	"finishes a ten-minute wait, a child run and a parallel branch from alarms alone after every Worker restarts",
	{ timeout: (DELAY_SECONDS + 300) * 1000, tags: ["acceptance"] },
	async ({ signal }) => {
		const child = await createWorkflow(
			workflow("Hold the child", {
				start: "hold",
				nodes: {
					hold: { type: "wait", for: CHILD_DELAY_SECONDS, then: { out: "done" } },
					done: { type: "end", result: "{{trigger.body.name}} checked" },
				},
			}),
			signal,
		)
		const parent = await createWorkflow(
			workflow("Wait ten minutes beside a child", {
				start: "fan",
				nodes: {
					fan: {
						type: "parallel",
						branches: {
							child: { automation_id: child, input: { name: "{{trigger.body.name}}" } },
							pause: { type: "inline", start: "delay" },
						},
						then: { out: "done", error: null },
					},
					delay: { type: "wait", for: DELAY_SECONDS, then: { out: "rested" } },
					rested: { type: "end", result: "rested" },
					done: {
						type: "end",
						result: "{{nodes.fan.output.child.result}} and {{nodes.fan.output.pause.result}}",
					},
				},
			}),
			signal,
		)
		const queued = await apiJson<AutomationRunQueued>(`/v1/automations/${parent}/run_with_input`, {
			method: "POST",
			body: { input: { name: "Inventory" } },
			signal,
		})
		expect(queued.status, JSON.stringify(queued.body)).toBe(201)
		const runPath = `/v1/automation_runs/${queued.body.id}`
		const startedAt = Date.now()
		const children = async () =>
			(
				await apiJson<ListAutomationRunsResponse>(`/v1/automations/${child}/runs`, { signal })
			).body.data.filter(({ parent_run_id }) => parent_run_id === queued.body.id)
		await expect
			.poll(children, { timeout: 30_000 })
			.toMatchObject([{ status: "waiting", wait: { node: "hold" } }])

		const { stage } = worker()
		await worker().crash()
		await start(stage, signal)

		// Nothing calls the API from here until the wait is due: the run must move on from its
		// own Durable Object alarms, with no request to wake a Worker or an in-memory fiber to carry it.
		await sleep(startedAt + DELAY_SECONDS * 1000 + SETTLE_MARGIN_MS - Date.now(), undefined, {
			signal,
		})
		expect(await apiJson<typeof AutomationRunResource.Encoded>(runPath, { signal })).toMatchObject({
			status: 200,
			body: { status: "succeeded", result: "Inventory checked and rested" },
		})
		expect(await children()).toMatchObject([{ status: "succeeded" }])
	},
)
