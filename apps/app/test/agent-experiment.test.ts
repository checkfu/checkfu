// @vitest-environment happy-dom
import type { JsonAgent } from "@checkfu/sdk/client"
import { BrowserHost } from "effect/ui/html"
import { fireEvent, waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { DASHBOARD_SCOPE_HEADER } from "../session-scope.ts"
import { AgentPage } from "../src/pages/Agent.ts"
import { mountView, stubApi, type } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

const at = "2026-12-11T00:00:00Z"
const id = "agent_reporter"
const endpoint = `/v1/agents/${id}`

const results = (version: number, runs: number, completed: number) => ({
	version,
	runs,
	completed,
	failed: runs - completed,
	completion_95: runs === 0 ? null : { low: 0.24, high: 0.76 },
	failure_95: runs === 0 ? null : { low: 0.24, high: 0.76 },
	p50_duration_ms: runs === 0 ? null : 1250,
	p90_duration_ms: runs === 0 ? null : 2000,
	cost_micro_usd: runs * 2000,
	unpriced_requests: 0,
	goals: [],
})

const running = "The agent has a running experiment. Promote or discard it first."

const world = async (refusal?: string) => {
	let state = "running"
	let version = 2
	let text: string | undefined
	const agent = (): JsonAgent => ({
		id,
		type: "agent",
		metadata: {},
		draft: null,
		name: "Reporter",
		version,
		model: { id: "fixture-model" },
		system: text ?? `Text of v${version}`,
		description: null,
		mcp_servers: [],
		skills: [],
		subagents: null,
		tools: [],
		created_at: at,
		updated_at: at,
		archived_at: null,
	})
	const sent = stubApi(({ method, path }) => {
		if (path === "/auth/session") {
			return {
				status: 204,
				body: null,
				headers: { [DASHBOARD_SCOPE_HEADER]: "fixture-dashboard-scope" },
			}
		}
		if (path === `${endpoint}/experiment`) {
			if (method === "POST") {
				if (refusal !== undefined) {
					return { status: 409, body: { error: { type: "conflict_error", message: refusal } } }
				}
				const change = sent.at(-1)?.body
				state = "over"
				version += JSON.stringify(change).includes("discard") ? 1 : 0
				return { body: { id: "exp_1" } }
			}
			return {
				body: {
					id: "exp_1",
					state,
					share: 30,
					confirmation: "confirm_1",
					baseline: results(1, 10, 5),
					candidate: results(2, 0, 0),
				},
			}
		}
		if (path.startsWith(`${endpoint}/versions`)) {
			return {
				body: {
					data: Array.from({ length: version }, (_, index) => ({
						version: version - index,
						updated_at: at,
					})),
					next_page: null,
				},
			}
		}
		if (path === endpoint && method === "POST") {
			if (state === "running") {
				return { status: 409, body: { error: { type: "conflict_error", message: running } } }
			}
			text = "My edit"
			version += 1
		}
		return { body: path === endpoint ? agent() : { data: [], next_page: null } }
	})
	const page = await mountView(`/agents/${id}`, (container) =>
		BrowserHost.mountEffect(
			AgentPage,
			{ _tag: "AgentDetail", params: { id }, search: { view: "versions" } },
			container,
		),
	)
	const press = async (name: string) =>
		fireEvent.click(await page.findByRole("button", { name }, { timeout: 10_000 }))
	const changes = () => sent.filter(({ method }) => method === "POST").map(({ body }) => body)
	return { page, press, changes }
}

it("says which share of new sessions gets which version, and promotes the candidate once asked", async () => {
	const { page, press, changes } = await world()
	await page.findByText(/Experiment running: 30% of new sessions get v2, the others v1\./u)
	await page.findByRole("link", { name: "Version 2 (in an experiment)" })
	await page.findByRole("link", { name: "Version 1 (current)" })
	expect(page.queryByRole("button", { name: /Roll back/u })).toBeNull()
	expect(page.getByRole("link", { name: "Start session" }).getAttribute("href")).toBe(
		`/sessions/new?agent=${id}`,
	)

	await press("Promote")
	await page.findByText(/give v2 to all new sessions\?/u)
	expect(changes()).toEqual([])
	await press("Promote v2")
	await page.findByText("Experiment over: new sessions get v2.")
	expect(changes()).toEqual([{ type: "promote", confirmation: "confirm_1" }])
	await page.findByRole("link", { name: "Version 2 (current)" })
	expect(page.queryByText(/Experiment running/u)).toBeNull()
}, 30_000)

it("shows how both versions did beside the choice and while it asks", async () => {
	const { page, press } = await world()
	const baseline = "v1: 5 of 10 runs completed (95% interval 24% to 76%), median 1.3 s, $0.02"
	await page.findByText(baseline)
	await page.findByText("v2: no finished runs yet")

	await press("Promote")
	await page.findByText(/give v2 to all new sessions\?/u)
	await page.findByText(baseline)
	await page.findByText("v2: no finished runs yet")
}, 30_000)

it("discards the candidate, or keeps the experiment when the person cancels", async () => {
	const { page, press, changes } = await world()
	await press("Discard")
	await page.findByText(/publish v1 again as v3 for all new sessions\?/u)
	await press("Cancel")
	await page.findByText(/Experiment running/u)
	expect(changes()).toEqual([])

	await press("Discard")
	await press("Discard v2")
	await page.findByText("Experiment over: new sessions get v1 again, published as v3.")
	expect(changes()).toEqual([{ type: "discard", confirmation: "confirm_1" }])
	await page.findByRole("link", { name: "Version 3 (current)" })
}, 30_000)

it("says why the experiment could not be changed and leaves it running", async () => {
	const refusal = "Read the current experiment before confirming a change."
	const { page, press } = await world(refusal)
	await press("Promote")
	await press("Promote v2")
	await page.findByText(refusal)
	await page.findByText(/Experiment running: 30%/u)
}, 30_000)

it("lets the person end the experiment beside an open edit, and then save that edit", async () => {
	const { page, press, changes } = await world()
	await press("Edit")
	const instructions = await page.findByLabelText<HTMLTextAreaElement>("System prompt", undefined, {
		timeout: 10_000,
	})
	await type(instructions, "My edit")
	await page.findByText(/Experiment running: 30%/u)
	await press("Save new version")
	await page.findByText(running)

	await press("Promote")
	await press("Promote v2")
	await page.findByText("Experiment over: new sessions get v2.")
	expect(instructions.value).toBe("My edit")
	await press("Check latest version")
	await waitFor(() =>
		expect(page.getByRole<HTMLButtonElement>("button", { name: "Save new version" }).disabled).toBe(
			false,
		),
	)
	await press("Save new version")
	await page.findByText("v3")
	expect(changes().at(-1)).toMatchObject({ system: "My edit", version: 2 })
}, 30_000)
