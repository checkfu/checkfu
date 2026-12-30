// @vitest-environment happy-dom
import type { JsonSession, JsonSessionEvent } from "@checkfu/sdk/client"
import { BrowserHost } from "effect/ui/html"
import { fireEvent, waitFor, within } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { keepFocus } from "../src/effect-ui/KeepFocus.ts"
import { SessionDiagnostics } from "../src/pages/SessionDiagnostics.ts"
import { SessionTurnInspector } from "../src/pages/SessionTurnInspector.ts"
import { loadSessionTrace } from "../src/session-diagnostics.ts"
import { modelRequestsOf } from "../src/session-model-requests.ts"
import { toolElapsedOf, turnElapsedOf } from "../src/session-timing.ts"
import { button, choose, mountView, press, stubApi } from "./native-dom.ts"

const at = "2026-11-28T12:00:00.000Z"
const session: JsonSession = {
	type: "session",
	id: "sess_trace",
	title: "Fix the parser",
	status: "idle",
	turn: 1,
	agent: {
		type: "agent",
		id: "agent_1",
		version: 2,
		name: "Developer",
		model: { id: "fixture" },
		system: null,
		description: null,
		tools: [],
		mcp_servers: [],
	},
	environment_id: "env_1",
	resources: [],
	mcp_server_credentials: [],
	machine_credentials: [],
	vault_ids: [],
	metadata: {},
	usage: {
		input_tokens: 10,
		output_tokens: 4,
		cache_read_input_tokens: 20,
		cache_creation_input_tokens: 30,
	},
	created_at: at,
	updated_at: at,
	archived_at: null,
}
const envelope = (seq: number, time = at) => ({
	id: `evt_${seq}`,
	seq,
	created_at: time,
	processed_at: time,
})
const message = (seq: number): JsonSessionEvent => ({
	...envelope(seq),
	type: "user.message",
	content: [{ type: "text", text: `Message ${seq}` }],
})

it("measures complete turns through tool pauses and leaves a paged-off start unknown", () => {
	const offset = (seq: number, ms: number) =>
		envelope(seq, new Date(Date.parse(at) + ms).toISOString())
	const events: ReadonlyArray<JsonSessionEvent> = [
		message(1),
		{ ...offset(2, 1000), type: "session.status_running", turn: 1 },
		{
			...offset(3, 2000),
			type: "session.status_idle",
			usage: { input_tokens: 0, output_tokens: 0 },
			turn: 1,
			stop_reason: { type: "requires_action", event_ids: ["tool_1"] },
			stop_details: null,
		},
		{
			...offset(4, 8000),
			type: "user.custom_tool_result",
			custom_tool_use_id: "tool_1",
			content: [{ type: "text", text: "The item is available." }],
		},
		{ ...offset(5, 8000), type: "session.status_running", turn: 1 },
		{
			...offset(6, 9000),
			type: "session.status_idle",
			usage: { input_tokens: 0, output_tokens: 0 },
			turn: 1,
			stop_reason: { type: "end_turn" },
			stop_details: null,
		},
		{ ...offset(7, 9000), type: "session.status_running", turn: 2 },
		{
			...offset(8, 11_000),
			type: "session.status_idle",
			usage: { input_tokens: 0, output_tokens: 0 },
			turn: 2,
			stop_reason: { type: "end_turn" },
			stop_details: null,
		},
	]
	// Turn 2 was already queued when turn 1 ended.
	expect([...turnElapsedOf(events, false)]).toEqual([
		[1, 8000],
		[2, 2000],
	])
	expect([...turnElapsedOf(events.slice(3), true)]).toEqual([[2, 2000]])
	expect([...turnElapsedOf(events, true)]).toEqual([
		[1, 8000],
		[2, 2000],
	])
})

afterEach(() => vi.unstubAllGlobals())

it("times and shows a turn that follows a skipped turn number, when only the turn before it is loaded", async () => {
	const ended = (seq: number, turn: number): JsonSessionEvent => ({
		...envelope(seq, new Date(Date.parse(at) + seq * 1000).toISOString()),
		type: "session.status_idle",
		usage: { input_tokens: 0, output_tokens: 0 },
		turn,
		stop_reason: { type: "end_turn" },
		stop_details: null,
	})
	// Turn 2 never started: its only message was taken back.
	const events: ReadonlyArray<JsonSessionEvent> = [
		ended(7, 1),
		{ ...envelope(8, "2026-11-28T12:00:08.000Z"), type: "session.status_running", turn: 3 },
		ended(9, 3),
	]
	expect([...turnElapsedOf(events, true)]).toEqual([[3, 1000]])

	const page = await mountView("/sessions/sess_trace", (container) =>
		BrowserHost.mountEffect(
			SessionTurnInspector,
			{
				sessionId: "sess_trace",
				turn: 3,
				endSeq: 9,
				events,
				hasEarlier: true,
				canLoadEarlier: true,
				loadingEarlier: false,
				locatingRequest: false,
				focus: false,
			},
			container,
		),
	)
	try {
		const panel = within(page.container)
		expect(await panel.findByText("No model requests recorded.")).toBeDefined()
		expect(panel.queryByText("Load earlier activity")).toBeNull()
	} finally {
		await page.unmount()
	}
})

it.each([
	{
		context: { used_tokens: 23_456, window_tokens: 128_000, compacted: true },
		line: "Context after this turn: 23,456 of 128,000 tokens · Earlier messages were summarized",
	},
	{
		context: { used_tokens: 23_456, compacted: false },
		line: "Context after this turn: 23,456 tokens",
	},
	{ context: undefined, line: undefined },
])("says how full the context is after a turn: $line", async ({ context, line }) => {
	const events: ReadonlyArray<JsonSessionEvent> = [
		{ ...envelope(1), type: "session.status_running", turn: 1 },
		{
			...envelope(2),
			type: "session.status_idle",
			turn: 1,
			stop_reason: { type: "end_turn" },
			stop_details: null,
			...(context === undefined ? {} : { context }),
		},
	]
	const page = await mountView("/sessions/sess_trace", (container) =>
		BrowserHost.mountEffect(
			SessionTurnInspector,
			{
				sessionId: "sess_trace",
				turn: 1,
				endSeq: 2,
				events,
				hasEarlier: false,
				canLoadEarlier: false,
				loadingEarlier: false,
				locatingRequest: false,
				focus: false,
			},
			container,
		),
	)
	try {
		await within(page.container).findByText("No model requests recorded.")
		expect(within(page.container).queryByText(/^Context after/u)?.textContent).toBe(line)
	} finally {
		await page.unmount()
	}
})

interface DiagnosticsProps {
	readonly session: JsonSession
	readonly canChange: boolean
}

const withDiagnostics = async (
	props: DiagnosticsProps,
	check: (
		container: HTMLElement,
		setProps: (props: DiagnosticsProps) => void,
		location: () => string,
	) => Promise<void>,
) => {
	const returnHref = "/sessions"
	const page = await mountView(`/sessions/${props.session.id}`, (container) =>
		BrowserHost.mountEffect(
			SessionDiagnostics,
			{ ...props, returnHref, writable: true },
			container,
		),
	)
	try {
		await check(
			page.container,
			(next) => page.root.setProps({ ...next, returnHref, writable: true }),
			() => page.location().url,
		)
	} finally {
		await page.unmount()
	}
}

it("captures every history page in sequence while excluding events appended after its cutoff", async () => {
	const requested: Array<string | null> = []
	vi.stubGlobal("fetch", async (input: string) => {
		const url = new URL(input, "https://app.test")
		if (!url.pathname.endsWith("/events")) {
			return Response.json(session)
		}
		const page = url.searchParams.get("page")
		requested.push(page)
		if (page === null) {
			return Response.json({ data: [message(5), message(4)], next_page: "older-a" })
		}
		if (page === "older-a") {
			return Response.json({ data: [message(3), message(2)], next_page: "older-b" })
		}
		return Response.json({ data: [message(6), message(1)], next_page: null })
	})
	const trace = await loadSessionTrace(session.id, new AbortController().signal)
	expect(requested).toEqual([null, "older-a", "older-b"])
	expect(trace.through_seq).toBe(5)
	expect(trace.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5])
	expect(trace.session.agent.version).toBe(2)
	expect(trace.session.usage).toEqual(session.usage)
	expect(Date.parse(trace.session_observed_at)).toBeLessThanOrEqual(Date.parse(trace.captured_at))
})

it("keeps open diagnostics on one event cutoff until refresh", { timeout: 30_000 }, async () => {
	let latest = 1
	const cuts: Array<number> = []
	vi.stubGlobal("fetch", async (input: string) => {
		const url = new URL(input, "https://app.test")
		if (!url.pathname.endsWith("/events")) {
			return Response.json(session)
		}
		cuts.push(latest)
		return Response.json({ data: [message(latest)], next_page: null })
	})
	await withDiagnostics({ session, canChange: true }, async (container, setProps) => {
		await waitFor(() => expect(container.textContent).toContain("through sequence 1"))
		latest = 2
		setProps({
			session: { ...session, agent: { ...session.agent, version: 3 } },
			canChange: true,
		})
		await within(container).findByText("3")
		expect(cuts).toEqual([1])
		expect(container.textContent).toContain("through sequence 1")
		expect(button(container, "Export trace").disabled).toBe(false)
		button(container, "Refresh details").click()
		await waitFor(() => expect(container.textContent).toContain("through sequence 2"))
		expect(cuts).toEqual([1, 2])
	})
})

it(
	"browses event pages, retries the same cursor, and filters on the server",
	{ tags: ["acceptance"] },
	async () => {
		const reply: JsonSessionEvent = {
			...envelope(22),
			type: "agent.message",
			content: [{ type: "text", text: "Saved reply" }],
		}
		const requests: Array<[string | null, ReadonlyArray<string>]> = []
		let fail = true
		stubApi(({ path }) => {
			const url = new URL(path, "https://app.test")
			if (!url.pathname.endsWith("/events")) {
				return { body: session }
			}
			const page = url.searchParams.get("page")
			const types = url.searchParams.getAll("types")
			requests.push([page, types])
			if (types.includes("agent.message")) {
				return {
					body:
						page === null
							? { data: [], next_page: "matching" }
							: { data: [reply], next_page: "matching" },
				}
			}
			if (page !== null && fail) {
				fail = false
				return {
					status: 403,
					body: {
						type: "error",
						error: { type: "permission_error", message: "Could not read this page." },
					},
				}
			}
			return {
				body:
					page === null
						? { data: [reply, message(21)], next_page: "older" }
						: { data: [message(1)], next_page: null },
			}
		})
		await withDiagnostics({ session, canChange: false }, async (container) => {
			const summary = await within(container).findByText("Recorded events")
			summary.click()
			const panel = within(container).getByRole("region", { name: "Recorded events" })
			const first = await within(panel).findByRole("button", {
				name: "#22 agent.message Saved reply",
			})
			expect(requests).toEqual([[null, []]])
			const selected = () => panel.querySelector("pre")
			expect(first.getAttribute("aria-expanded")).toBe("false")
			expect(selected()).toBeNull()
			first.focus()
			first.click()
			await waitFor(() => expect(first.getAttribute("aria-expanded")).toBe("true"))
			expect(first.nextElementSibling).toBe(selected())
			expect(selected()?.textContent).toBe(JSON.stringify(reply, null, 2))
			expect(selected()?.tabIndex).toBe(0)
			expect(document.activeElement).toBe(first)
			first.click()
			await waitFor(() => expect(first.getAttribute("aria-expanded")).toBe("false"))
			expect(selected()).toBeNull()

			button(panel, "Older events").click()
			const retry = await within(panel).findByRole("button", { name: "Retry events" })
			retry.click()
			await within(panel).findByRole("button", { name: "#1 user.message Message 1" })
			expect(requests).toEqual([
				[null, []],
				["older", []],
				["older", []],
			])
			expect(button(panel, "Older events").disabled).toBe(true)
			button(panel, "Newer events").click()
			await within(panel).findByRole("button", { name: "#22 agent.message Saved reply" })
			expect(selected()).toBeNull()

			fireEvent.change(within(panel).getByLabelText("Event type"), {
				target: { value: "agent.message" },
			})
			await within(panel).findByText("No matching events.")
			expect(requests.at(-1)).toEqual([null, ["agent.message"]])
			button(panel, "Older events").click()
			await within(panel).findByRole("button", { name: "#22 agent.message Saved reply" })
			expect(requests.at(-1)).toEqual(["matching", ["agent.message"]])
			expect(button(panel, "Older events").disabled).toBe(true)
			await within(panel).findByText(/repeated a page/u)
		})
	},
)

it("aborts a retried event read when the event filter changes", async () => {
	const started = Promise.withResolvers<void>()
	const aborted = Promise.withResolvers<void>()
	let first = true
	vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
		const url = new URL(input, "https://app.test")
		if (url.searchParams.getAll("types").includes("agent.message")) {
			return Response.json({ data: [], next_page: null })
		}
		if (first) {
			first = false
			return Response.json(
				{ type: "error", error: { type: "permission_error", message: "Try again." } },
				{ status: 403 },
			)
		}
		started.resolve()
		return new Promise<Response>((_, reject) => {
			init?.signal?.addEventListener(
				"abort",
				() => {
					aborted.resolve()
					reject(init.signal?.reason)
				},
				{ once: true },
			)
		})
	})
	await withDiagnostics({ session, canChange: false }, async (container) => {
		const summary = await within(container).findByText("Recorded events")
		summary.click()
		const panel = within(container).getByRole("region", { name: "Recorded events" })
		const retry = await within(panel).findByRole("button", { name: "Retry events" })
		retry.click()
		await started.promise
		fireEvent.change(within(panel).getByLabelText("Event type"), {
			target: { value: "agent.message" },
		})
		await within(panel).findByText("No matching events.")
		await aborted.promise
	})
})

it("selects a new runtime for future turns from Session details", async () => {
	const next = {
		...session,
		runtime: { model: { id: "gpt-5.4" }, generation: 1 },
	} as const
	const sent = stubApi(({ path, method }) => ({
		body: path.includes("/events")
			? { data: [], next_page: null }
			: method === "POST"
				? next
				: session,
	}))
	await withDiagnostics({ session, canChange: true }, async (container) => {
		const view = within(container)
		view.getByText("Change model").click()
		expect(view.queryByRole("link", { name: "start a new Session" })).toBeNull()
		const submit = button(container, "Use for future turns")
		expect(submit.disabled).toBe(true)
		fireEvent.input(view.getByLabelText("Model"), { target: { value: "gpt-5.4" } })
		await waitFor(() => expect(submit.disabled).toBe(false))
		submit.click()
		await waitFor(() =>
			expect(sent.filter(({ method }) => method === "POST")).toMatchObject([
				{
					path: `/v1/sessions/${session.id}/runtime`,
					body: { model: "gpt-5.4" },
				},
			]),
		)
	})
	await withDiagnostics({ session: next, canChange: false }, async (container) => {
		expect(container.querySelector("dd")?.textContent).toBe("gpt-5.4")
		expect(container.querySelector("fieldset")?.disabled).toBe(true)
	})
})

it("moves an idle session to another version of its agent, and shows what left it or why it stayed", async () => {
	const refusal = `Session ${session.id} belongs to Automation run run_1 and keeps its Agent version. Fork the session and move the fork.`
	const moved = {
		...session,
		agent: { ...session.agent, version: 3 },
		removed_resources: [
			{ type: "skill", id: "sesrsc_1", artifact_id: "art_1", version: 1, name: "Release notes" },
		],
	}
	const sent = stubApi(({ path, method, body }) =>
		path.includes("/versions")
			? {
					body: {
						data: [3, 2, 1].map((version) => ({ version, updated_at: at })),
						next_page: null,
					},
				}
			: path.includes("/events")
				? { body: { data: [], next_page: null } }
				: method !== "POST"
					? { body: session }
					: (body as { readonly agent_version: number }).agent_version === 3
						? { body: moved }
						: {
								status: 409,
								body: { type: "error", error: { type: "conflict_error", message: refusal } },
							},
	)
	await withDiagnostics({ session, canChange: true }, async (container, setProps) => {
		const view = within(container)
		const versionsRead = () => sent.filter(({ path }) => path.includes("/versions")).length
		expect(versionsRead()).toBe(0)
		view.getByText("Change agent version").click()
		const versions = await view.findByLabelText<HTMLSelectElement>("Agent version")
		await view.findByRole("option", { name: "Version 3" })
		expect(view.getByRole("option", { name: "Version 2 (current)" })).toBeDefined()
		const move = button(container, "Use from the next turn")
		expect(move.disabled).toBe(true)
		await choose(versions, "2")
		expect(move.disabled).toBe(true)

		await choose(versions, "3")
		move.click()
		const status = await view.findByText("Moved to version 3. No longer mounted: Release notes.")
		await waitFor(() => expect(document.activeElement).toBe(status))
		setProps({ session: moved, canChange: true })
		await view.findByRole("option", { name: "Version 3 (current)" })
		expect(view.getByText(/Moved to version 3/u)).toBeDefined()

		await choose(versions, "1")
		expect(view.queryByText(/Moved to version 3/u)).toBeNull()
		button(container, "Use from the next turn").click()
		const reason = await view.findByText(refusal)
		await waitFor(() => expect(document.activeElement?.textContent).toBe(reason.textContent))
		expect(sent.filter(({ method }) => method === "POST")).toMatchObject([
			{ path: `/v1/sessions/${session.id}`, body: { agent_version: 3 } },
			{ path: `/v1/sessions/${session.id}`, body: { agent_version: 1 } },
		])

		setProps({ session: moved, canChange: false })
		await waitFor(() => expect(versions.closest("fieldset")?.disabled).toBe(true))
		expect(view.getByText(refusal)).toBeDefined()
		expect(view.queryByText(/^Finish the current turn before changing the agent/u)).toBeNull()

		setProps({ session: moved, canChange: true })
		await waitFor(() => expect(view.queryByText(refusal)).toBeNull())
		setProps({ session: moved, canChange: false })
		await view.findByText("Finish the current turn before changing the agent version.")
	})
})

it("gives the focus back to the button when the turn that refused a move ends", async () => {
	const refusal = "A turn is running."
	stubApi(({ path, method }) =>
		path.includes("/versions")
			? {
					body: {
						data: [3, 2].map((version) => ({ version, updated_at: at })),
						next_page: null,
					},
				}
			: path.includes("/events")
				? { body: { data: [], next_page: null } }
				: method === "POST"
					? { status: 409, body: { error: { type: "conflict_error", message: refusal } } }
					: { body: session },
	)
	await withDiagnostics({ session, canChange: true }, async (container, setProps) => {
		const { stop } = keepFocus(container)
		try {
			const view = within(container)
			view.getByText("Change agent version").click()
			await view.findByRole("option", { name: "Version 3" })
			await choose(view.getByLabelText<HTMLSelectElement>("Agent version"), "3")
			const move = button(container, "Use from the next turn")
			const pressed = press(move)
			// A browser drops the focus of a button that its fieldset disables; happy-dom keeps it.
			await waitFor(() => expect(move.closest("fieldset")?.disabled).toBe(true))
			move.blur()
			await pressed
			const reason = await view.findByText(refusal)
			await waitFor(() => expect(document.activeElement?.textContent).toBe(reason.textContent))
			setProps({ session, canChange: false })
			await waitFor(() => expect(move.closest("fieldset")?.disabled).toBe(true))
			setProps({ session, canChange: true })
			await waitFor(() => expect(view.queryByText(refusal)).toBeNull())
			await waitFor(() => expect(document.activeElement).toBe(move))
		} finally {
			stop()
		}
	})
})

it("drops the note of a move once the session is on another version", async () => {
	const onVersion = (version: number) => ({
		...session,
		agent: { ...session.agent, version },
	})
	stubApi(({ path, method }) => ({
		body: path.includes("/versions")
			? { data: [3, 2, 1].map((version) => ({ version, updated_at: at })), next_page: null }
			: path.includes("/events")
				? { data: [], next_page: null }
				: onVersion(method === "POST" ? 3 : 2),
	}))
	await withDiagnostics({ session: onVersion(2), canChange: true }, async (container, setProps) => {
		const view = within(container)
		view.getByText("Change agent version").click()
		await view.findByRole("option", { name: "Version 3" })
		await choose(view.getByLabelText<HTMLSelectElement>("Agent version"), "3")
		button(container, "Use from the next turn").click()
		await view.findByText("Moved to version 3.")
		setProps({ session: onVersion(3), canChange: true })
		await view.findByRole("option", { name: "Version 3 (current)" })
		setProps({ session: onVersion(1), canChange: true })
		await view.findByRole("option", { name: "Version 1 (current)" })
		expect(view.queryByText(/Moved to version/u)).toBeNull()
		setProps({ session: onVersion(4), canChange: true })
		const newer = await view.findByRole<HTMLOptionElement>("option", {
			name: "Version 4 (current)",
		})
		expect(newer.disabled).toBe(true)
	})
})

it("reads the scheduled messages when asked, says when each is sent, and stops a repeating one", async () => {
	const input = (id: string, text: string, scheduled_for: string | null, more = {}) => ({
		type: "session_input",
		id,
		turn: null,
		queued_at: at,
		content: [{ type: "text", text }],
		scheduled_for,
		...more,
	})
	let held = [
		input("evt_waiting", "Waits behind the turn.", null),
		input("evt_once", "Remind me to stretch.", "2026-12-01T09:00:00.000Z"),
		input("evt_daily", "Plan the day.", "2026-12-02T08:00:00.000Z", {
			repeat: { expression: "0 8 * * *", timezone: "Europe/London" },
		}),
	]
	let refusal: string | undefined = "Try again shortly."
	const sent = stubApi(({ path, method }) => {
		if (path.includes("/events")) {
			return { body: { data: [], next_page: null } }
		}
		if (method !== "DELETE") {
			return { body: { data: held, next_page: null } }
		}
		if (refusal !== undefined) {
			const body = { type: "error", error: { type: "conflict_error", message: refusal } }
			refusal = undefined
			return { status: 409, body }
		}
		held = held.filter(({ id }) => id !== "evt_daily")
		return { body: { type: "session_input_cancelled", id: "evt_daily" } }
	})
	await withDiagnostics({ session, canChange: true }, async (container, setProps) => {
		const view = within(container)
		const reads = () =>
			sent.filter(({ path, method }) => method === "GET" && path.includes("/inputs")).length
		expect(reads()).toBe(0)
		view.getByText("Scheduled messages").click()
		const list = await view.findByRole("list", { name: "Scheduled messages" })
		const rows = within(list).getAllByRole("listitem")
		expect(rows.map((row) => row.textContent)).toEqual([
			expect.stringContaining("Remind me to stretch.Sends at "),
			expect.stringMatching(
				/Plan the day\.Repeats: Every day at 08:00 · Europe\/London\. Next at .*8:00/u,
			),
		])
		const stop = { name: "Stop: Plan the day." }
		view.getByRole("button", stop).click()
		await view.findByText("Try again shortly.")
		await waitFor(() => expect(document.activeElement).toBe(view.getByRole("button", stop)))
		view.getByRole("button", stop).click()
		await waitFor(() => expect(view.queryByText(/Plan the day/u)).toBeNull())
		await waitFor(() => expect(document.activeElement?.tagName).toBe("SUMMARY"))
		expect(view.getByText(/Remind me to stretch/u)).toBeDefined()
		expect(sent.filter(({ method }) => method === "DELETE").map(({ path }) => path)).toEqual(
			Array.from({ length: 2 }, () => `/v1/sessions/${session.id}/inputs/evt_daily`),
		)

		held = [input("evt_new", "Water the plants.", "2026-12-03T09:00:00.000Z")]
		setProps({ session: { ...session, status: "running", turn: 2 }, canChange: true })
		await view.findByText(/Water the plants/u)
		held = []
		button(container, "Refresh details").click()
		await view.findByText("No messages are scheduled.")
	})
})

it("guides pinned Session model changes and keeps manual IDs and server validation", async () => {
	const pinned: JsonSession = {
		...session,
		agent: {
			...session.agent,
			model: { id: "fixture", provider_credential_id: "credential-fixture" },
		},
		runtime: { model: { id: "checkfu/provider-a/current" }, generation: 1 },
	}
	const compatible = "checkfu/provider-a/suggested"
	const incompatible = "checkfu/provider-b/suggested"
	const manual = "checkfu/provider-a/manual"
	const rejection = "Choose a model that uses the Agent's active provider credential."
	const calls = stubApi(({ method, path, body }) => {
		const url = new URL(path, "https://app.test")
		if (url.pathname === "/v1/models") {
			return {
				body: {
					data: [
						{ type: "model", id: compatible },
						{ type: "model", id: incompatible },
					],
					next_page: null,
				},
			}
		}
		if (url.pathname.endsWith("/events")) {
			return { body: { data: [], next_page: null } }
		}
		if (method === "POST" && url.pathname.endsWith("/runtime")) {
			return (body as { readonly model: string }).model === manual
				? { body: { ...pinned, runtime: { ...pinned.runtime, model: { id: manual } } } }
				: {
						status: 400,
						body: { type: "error", error: { type: "invalid_request_error", message: rejection } },
					}
		}
		return { body: pinned }
	})
	await withDiagnostics({ session: pinned, canChange: true }, async (container, _, location) => {
		const view = within(container)
		view.getByText("Change model").click()
		const recovery = view.getByRole("link", { name: "start a new Session" })
		expect(recovery.getAttribute("href")).toBe("/sessions/new")
		expect(container.textContent).toContain("Choose a model from the same provider")
		expect(container.textContent).not.toContain("credential-fixture")

		const field = view.getByLabelText("Model")
		const hints = (field.getAttribute("aria-describedby") ?? "")
			.split(" ")
			.map((id) => document.getElementById(id)?.textContent)
		expect(hints).toEqual([
			"Choose a suggestion or enter a model ID configured for this deployment.",
			expect.stringContaining("Choose a model from the same provider"),
		])
		fireEvent.focusIn(field)
		await waitFor(() =>
			expect(
				Array.from(container.querySelectorAll("datalist option"), (option) =>
					option.getAttribute("value"),
				),
			).toEqual([compatible, incompatible]),
		)
		const search = calls.find(({ path }) => path.startsWith("/v1/models?"))
		expect(
			search && Array.from(new URL(search.path, "https://app.test").searchParams.keys()),
		).toEqual(["search"])
		const submit = button(container, "Use for future turns")
		fireEvent.input(field, { target: { value: incompatible } })
		await waitFor(() => expect(submit.disabled).toBe(false))
		submit.click()
		await view.findByText(rejection)

		fireEvent.input(field, { target: { value: manual } })
		await waitFor(() => expect(submit.disabled).toBe(false))
		submit.click()
		await waitFor(() =>
			expect(calls.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
				{ model: incompatible },
				{ model: manual },
			]),
		)
		await waitFor(() => expect(view.queryByText(rejection)).toBeNull())
		recovery.click()
		await waitFor(() => expect(location()).toBe("/sessions/new"))
	})
})

it("stops on a repeated history cursor instead of exporting a partial or duplicated trace", async () => {
	let pages = 0
	vi.stubGlobal("fetch", async (input: string) => {
		if (!input.includes("/events")) {
			return Response.json(session)
		}
		pages += 1
		return Response.json({ data: [message(pages === 1 ? 2 : 1)], next_page: "repeated" })
	})
	await expect(loadSessionTrace(session.id, new AbortController().signal)).rejects.toThrow(
		"repeated a page",
	)
	expect(pages).toBe(2)
})

it("continues through an empty page without discarding older history", async () => {
	vi.stubGlobal("fetch", async (input: string) => {
		const url = new URL(input, "https://app.test")
		if (!url.pathname.endsWith("/events")) {
			return Response.json(session)
		}
		return Response.json(
			url.searchParams.has("page")
				? { data: [message(2), message(1)], next_page: null }
				: { data: [], next_page: "older" },
		)
	})
	const trace = await loadSessionTrace(session.id, new AbortController().signal)
	expect(trace.through_seq).toBe(2)
	expect(trace.events.map((event) => event.seq)).toEqual([1, 2])
})

it("stops collecting history after cancellation", async () => {
	const controller = new AbortController()
	let pages = 0
	vi.stubGlobal("fetch", async (input: string) => {
		if (!input.includes("/events")) {
			return Response.json(session)
		}
		pages += 1
		controller.abort()
		return Response.json({ data: [message(2)], next_page: "older" })
	})
	await expect(loadSessionTrace(session.id, controller.signal)).rejects.toThrow()
	expect(pages).toBe(1)
})

it("pairs model and tool timestamps by identity, includes approval wait, and leaves unfinished calls without a duration", () => {
	const events: ReadonlyArray<JsonSessionEvent> = [
		{ ...envelope(1), type: "span.model_request_start", model_request_start_id: "request-a" },
		{
			...envelope(2, "2026-11-28T12:00:00.250Z"),
			type: "span.model_request_end",
			model_request_start_id: "request-a",
			model_usage: { input_tokens: 3, output_tokens: 2 },
			is_error: false,
		},
		{
			...envelope(3),
			type: "agent.mcp_tool_use",
			tool_use_id: "docs",
			name: "search",
			mcp_server_name: "docs",
			input: { query: "parser" },
			evaluated_permission: "ask",
		},
		{
			...envelope(4, "2026-11-28T12:00:05.000Z"),
			type: "user.tool_confirmation",
			tool_use_id: "docs",
			result: "allow",
		},
		{
			...envelope(5, "2026-11-28T12:00:05.500Z"),
			type: "agent.mcp_tool_result",
			tool_use_id: "docs",
			content: [{ type: "text", text: "Found" }],
			is_error: false,
		},
		{ ...envelope(6), type: "span.model_request_start", model_request_start_id: "request-b" },
		{
			...envelope(7),
			type: "agent.tool_use",
			tool_use_id: "unfinished",
			name: "bash",
			input: { command: "test" },
		},
	]
	expect(modelRequestsOf(events).map((request) => [request.id, request.elapsed_ms])).toEqual([
		["request-a", 250],
		["request-b", null],
	])
	expect([...toolElapsedOf(events)]).toEqual([["docs", 5500]])
})

it("keeps unavailable processing timestamps distinct from a zero-duration completed call", () => {
	const events: ReadonlyArray<JsonSessionEvent> = [
		{
			...envelope(1),
			processed_at: null,
			type: "span.model_request_start",
			model_request_start_id: "request",
		},
		{
			...envelope(2),
			type: "span.model_request_end",
			model_request_start_id: "request",
			model_usage: { input_tokens: 0, output_tokens: 0 },
			is_error: false,
		},
		{
			...envelope(3),
			processed_at: null,
			type: "agent.tool_use",
			tool_use_id: "call",
			name: "read",
			input: { path: "/workspace/input.ts" },
		},
		{
			...envelope(4),
			type: "agent.tool_result",
			tool_use_id: "call",
			is_error: false,
			content: [{ type: "text", text: "source" }],
		},
	]
	expect(modelRequestsOf(events)).toMatchObject([{ completed: true, elapsed_ms: null }])
	expect([...toolElapsedOf(events)]).toEqual([])
})

it("omits batched tool timings and ends a denied call at its recorded answer", () => {
	const events: ReadonlyArray<JsonSessionEvent> = [
		{
			...envelope(1),
			type: "agent.tool_use",
			tool_use_id: "batched",
			name: "read",
			input: { path: "/workspace/source.ts" },
		},
		{
			...envelope(2),
			type: "agent.tool_result",
			tool_use_id: "batched",
			is_error: false,
			content: [{ type: "text", text: "source" }],
		},
		{
			...envelope(3),
			type: "agent.mcp_tool_use",
			tool_use_id: "denied",
			mcp_server_name: "docs",
			name: "update",
			input: {},
			evaluated_permission: "ask",
		},
		{
			...envelope(4, "2026-11-28T12:00:03.000Z"),
			type: "user.tool_confirmation",
			tool_use_id: "denied",
			result: "deny",
		},
		{
			...envelope(5, "2026-11-28T12:00:04.000Z"),
			type: "agent.mcp_tool_result",
			tool_use_id: "denied",
			is_error: true,
			content: [{ type: "text", text: "Denied" }],
		},
	]
	expect([...toolElapsedOf(events)]).toEqual([["denied", 3000]])
})
