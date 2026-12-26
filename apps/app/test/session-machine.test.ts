// @vitest-environment happy-dom
import type { JsonSession } from "@checkfu/sdk/client"
import { waitFor } from "@testing-library/dom"
import { BrowserHost } from "effect/ui/html"
import { afterEach, expect, it, vi } from "vitest"
import { SessionDetail } from "../src/pages/SessionDetail.ts"
// Loads the lazy summary before a test waits for it.
import "../src/pages/SessionInspectorSections.ts"
import { mountView, refreshFromVisibility, stubApi } from "./native-dom.ts"

const at = "2026-11-24T00:00:00.000Z"
const session: JsonSession = {
	id: "sesn_1",
	type: "session",
	title: "Triage",
	status: "idle",
	turn: 1,
	agent: {
		type: "agent",
		id: "agent_1",
		version: 1,
		name: "Triage",
		model: { id: "fixture-model" },
		system: null,
		description: null,
		mcp_servers: [],
		tools: [],
	},
	environment_id: "env_1",
	mcp_server_credentials: [],
	machine_credentials: [],
	vault_ids: [],
	metadata: {},
	resources: [],
	usage: { input_tokens: 1, output_tokens: 1 },
	created_at: at,
	updated_at: at,
	archived_at: null,
}
const minutesFromNow = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString()

class QuietSource extends EventTarget {
	readonly readyState = 1
	close() {}
}

afterEach(() => vi.unstubAllGlobals())

const open = async (first: JsonSession) => {
	let current = first
	vi.stubGlobal("EventSource", QuietSource)
	stubApi(({ path }) => ({
		body: path.endsWith("/outputs")
			? {
					type: "session_outputs",
					session_id: session.id,
					status: "none",
					turn: 0,
					reason: null,
					recorded_at: null,
					files: [],
					skipped: [],
				}
			: path === `/v1/sessions/${session.id}`
				? current
				: { data: [], next_page: null },
	}))
	const page = await mountView(`/sessions/${session.id}`, (container) =>
		BrowserHost.mountEffect(SessionDetail, { sessionId: session.id }, container),
	)
	await page.findByRole("heading", { name: "Triage" })
	await waitFor(() => expect(page.container.querySelectorAll("dt").length).toBeGreaterThan(0))
	const fact = (term: string) =>
		[...page.container.querySelectorAll("dt")].find(({ textContent }) => textContent === term)
			?.nextElementSibling
	return {
		...page,
		fact: (term: string) => fact(term)?.textContent,
		lines: (term: string) => [...(fact(term)?.children ?? [])].map((line) => line.textContent),
		becomes: (next: JsonSession) => {
			current = next
			return refreshFromVisibility()
		},
	}
}

it("shows what keeps the session's machine up, and that work goes on in an idle session", async () => {
	const page = await open({
		...session,
		settled: false,
		machine: { state: "awake", reason: "background_process", sleeps_at: minutesFromNow(30) },
	})
	expect(page.fact("Machine")).toMatch(
		/^Awake: a background process holds it, until .*\d:\d\d.* at the latest$/u,
	)
	expect(page.queryByText("Idle, not settled")).not.toBeNull()

	await page.becomes({
		...session,
		settled: true,
		machine: { state: "awake", reason: "idle_timer", sleeps_at: minutesFromNow(5) },
	})
	await waitFor(() =>
		expect(page.fact("Machine")).toMatch(/^Awake: waits for more work, sleeps at .*\d:\d\d/u),
	)
	expect(page.queryByText("Idle")).not.toBeNull()

	await page.becomes({ ...session, settled: true, machine: { state: "asleep" } })
	await waitFor(() => expect(page.fact("Machine")).toBe("Asleep"))
})

it("says why the state of a machine is unknown", async () => {
	const page = await open({
		...session,
		settled: true,
		machine: { state: "unknown", runner_seen_at: minutesFromNow(-10) },
	})
	expect(page.fact("Machine")).toBe("Unknown: its runner last called 10m ago")
	await page.becomes({
		...session,
		settled: true,
		machine: { state: "unknown", runner_seen_at: null },
	})
	await waitFor(() => expect(page.fact("Machine")).toBe("Unknown: no call of its runner is known"))
	await page.becomes({ ...session, settled: false, machine: { state: "unreadable" } })
	await waitFor(() => expect(page.fact("Machine")).toBe("Unreadable: its state could not be read"))
})

it("lists the session's services with their state and restarts", async () => {
	const page = await open({
		...session,
		settled: true,
		machine: { state: "awake", reason: "command", sleeps_at: null },
		services: [
			{ name: "web", state: "ready", restarts: 0, log_tail: "" },
			{ name: "db", state: "failed", restarts: 2, log_tail: "no space left" },
		],
	})
	expect(page.fact("Machine")).toBe("Awake: starting or running a command")
	expect(page.lines("Services")).toEqual(["web: ready", "db: failed, restarted 2 times"])
})

it("shows no machine or services for a session that used none", async () => {
	const page = await open({ ...session, settled: true })
	expect(page.fact("Tokens")).toBe("2")
	expect([page.fact("Machine"), page.fact("Services")]).toEqual([undefined, undefined])
	expect(page.queryByText("Idle")).not.toBeNull()
})
