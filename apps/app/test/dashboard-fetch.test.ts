import {
	agentsSuggestInstructions,
	automationsCalibration,
	evalRunsCompare,
	evalRunsRetrieve,
	evalSetsRunsList,
	operationUrl,
} from "@checkfu/sdk/fetch"
import { afterEach, expect, it, vi } from "vitest"
import { dashboardFetch } from "../src/dashboard-fetch.ts"
import { deploymentApiUrl } from "../src/deployment-api-url.ts"
import { pageBindings } from "../src/inbound-endpoints.ts"

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

it.each([
	["the deployment's API URL", deploymentApiUrl],
	["the incoming endpoints", () => pageBindings(null)],
])("says that the connection was lost while reading %s", async (_name, read) => {
	vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")))
	await expect(read()).rejects.toThrow("The connection was lost before Checkfu answered.")
})

/** The status the page gets when the first answer is `first` and every later one is good, and the requests sent. */
const readAfter = async (first: Response, url = "/v1/agents", init?: RequestInit) => {
	vi.useFakeTimers()
	let sent = 0
	vi.stubGlobal("fetch", async () => {
		sent += 1
		return sent === 1 ? first : Response.json({})
	})
	const answer = dashboardFetch(url, init)
	await vi.advanceTimersByTimeAsync(499)
	const early = sent
	await vi.advanceTimersByTimeAsync(1)
	return { status: (await answer).status, early, sent }
}

const failed = (status: number, headers: Record<string, string> = {}) =>
	new Response("", { status, headers })

it.each([
	["a 503", failed(503)],
	["a 500", failed(500)],
	["a wait of two seconds", failed(503, { "retry-after": "2" })],
])("reads once more, half a second after %s", async (_name, first) => {
	expect(await readAfter(first)).toEqual({ status: 200, early: 1, sent: 2 })
})

it.each<{ why: string; first: Response; url?: string; init?: RequestInit }>([
	{ why: "the API says not to", first: failed(503, { "x-should-retry": "false" }) },
	{ why: "the API asks for a longer wait", first: failed(503, { "retry-after": "30" }) },
	{
		why: "the API names a time",
		first: failed(503, { "retry-after": "Sat, 26 Dec 2026 12:00:00 GMT" }),
	},
	{ why: "the request was refused", first: failed(404) },
	{ why: "the limit was reached", first: failed(429) },
	{ why: "it was a write", first: failed(503), init: { method: "POST" } },
])("does not ask again when $why", async ({ first, url, init }) => {
	expect(await readAfter(first, url, init)).toEqual({ status: first.status, early: 1, sent: 1 })
})

it.each([
	["an eval run", operationUrl(evalRunsRetrieve, { path: { eval_run_id: "evrun_1" } })],
	[
		"a comparison of eval runs",
		operationUrl(evalRunsCompare, {
			path: { eval_run_id: "evrun_1" },
			query: { with: "evrun_2" },
		}),
	],
	[
		"the runs of an eval set",
		operationUrl(evalSetsRunsList, { path: { eval_set_id: "evset_1" }, query: { limit: 20 } }),
	],
	[
		"the instruction suggestions of an agent",
		operationUrl(agentsSuggestInstructions, {
			path: { agent_id: "agent_1" },
			query: { eval_set_id: "evset_1" },
		}),
	],
	[
		"the calibration of a decision",
		operationUrl(automationsCalibration, { path: { automation_id: "auto_1", node: "judge" } }),
	],
	["a calibration with a query", "/v1/automations/auto_1/nodes/judge/calibration?limit=20"],
])("does not ask again for %s, which may ask a model", async (_name, url) => {
	expect(await readAfter(failed(503), url)).toEqual({ status: 503, early: 1, sent: 1 })
})

it.each(["/v1/eval_sets?page=2", "/v1/sessions/sess_1/runs", "/v1/activity?actor=/calibration"])(
	"reads %s once more",
	async (url) => {
		expect(await readAfter(failed(503), url)).toEqual({ status: 200, early: 1, sent: 2 })
	},
)

it("returns the second failure without a third request", async () => {
	vi.useFakeTimers()
	const fetch = vi.fn(async () => failed(502))
	vi.stubGlobal("fetch", fetch)
	const answer = dashboardFetch("/v1/agents")
	await vi.advanceTimersByTimeAsync(10_000)
	expect([(await answer).status, fetch.mock.calls.length]).toEqual([502, 2])
})

it("does not ask again for a page that was left meanwhile", async () => {
	vi.useFakeTimers()
	const fetch = vi.fn(async () => failed(503))
	vi.stubGlobal("fetch", fetch)
	const left = new AbortController()
	const answer = expect(dashboardFetch("/v1/agents", { signal: left.signal })).rejects.toThrow(
		"left",
	)
	await vi.advanceTimersByTimeAsync(100)
	left.abort(new Error("left"))
	await vi.advanceTimersByTimeAsync(400)
	await answer
	expect(fetch).toHaveBeenCalledOnce()
})
