// @vitest-environment happy-dom
import { submittedSessionEventId } from "@checkfu/domain/Session"
import type { JsonSession, JsonSessionEvent } from "@checkfu/sdk/client"
import { BrowserHost } from "effect/ui/html"
import { fireEvent, waitFor } from "@testing-library/dom"
import { afterEach, expect, it, vi } from "vitest"
import { holds } from "../src/effect-ui/DraftGuard.ts"
import { SessionDetail } from "../src/pages/SessionDetail.ts"
import {
	button,
	click,
	flush,
	mountView,
	settle,
	stubApi,
	refreshFromVisibility,
} from "./native-dom.ts"
import { previewEvents } from "./transcript-fixture.ts"

const id = "sess_paging"
const at = "2026-11-24T00:00:00.000Z"
const idle: JsonSessionEvent = {
	id: "evt_pause",
	type: "session.status_idle",
	usage: { input_tokens: 0, output_tokens: 0 },
	stop_details: null,
	seq: 4,
	turn: 1,
	created_at: at,
	processed_at: at,
	stop_reason: { type: "requires_action", event_ids: ["tu_waiting"] },
}
const session = {
	id,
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
} satisfies JsonSession

class LiveSource extends EventTarget {
	readonly readyState = 1
	close() {}
}

afterEach(() => vi.unstubAllGlobals())

const eventsPath = `/v1/sessions/${id}/events`
const open = () =>
	mountView("/sessions/" + id, (container) =>
		BrowserHost.mountEffect(SessionDetail, { sessionId: id }, container),
	)

const noOutputs = {
	type: "session_outputs",
	session_id: id,
	status: "none",
	turn: 0,
	reason: null,
	recorded_at: null,
	files: [],
	skipped: [],
}

const serve = (
	eventPage: (url: URL, init?: RequestInit) => Response | Promise<Response>,
	snapshot: () => JsonSession = () => session,
) => {
	vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
		const url = new URL(input, "https://dashboard.test")
		if (url.pathname === eventsPath) {
			return eventPage(url, init)
		}
		if (url.pathname.endsWith("/outputs")) {
			return Response.json(noOutputs)
		}
		return Response.json(snapshot())
	})
}

it.each([
	{ label: "a repeat", cursors: ["next", "next"], count: 2, broken: true },
	{ label: "an alternating cycle", cursors: ["one", "two", "one"], count: 3, broken: true },
	{ label: "a blank token", cursors: [" "], count: 1, broken: true },
	{ label: "a valid traversal", cursors: ["one", "two", null], count: 3, broken: false },
])("retains all loaded pages and stops on $label", async ({ cursors, count, broken }) => {
	vi.stubGlobal("EventSource", LiveSource)
	let returned = 0
	serve(() =>
		Response.json({
			data: [
				idle,
				{
					...idle,
					id: `evt_message_${returned}`,
					seq: -returned,
					type: "user.message",
					content: [{ type: "text", text: `Loaded page ${returned + 1}` }],
				},
			],
			next_page: cursors[returned++] ?? null,
		}),
	)
	const page = await open()
	await page.findByText(`Loaded page ${count}`)
	await waitFor(() => {
		expect(page.container.textContent).toContain(
			broken ? "invalid continuation" : "not in this session's history",
		)
	})
	expect(returned).toBe(count)
})

const returnPaths = [
	"/sessions",
	"/automations/auto_report/runs/4",
	"/agents/agent_1?version=1&view=sessions&title=reading",
]

it.each(returnPaths)("keeps the Session return path %s through reauthentication", async (from) => {
	const sources: Array<FixtureSource> = []
	class FixtureSource extends EventTarget {
		readyState = 1
		constructor() {
			super()
			sources.push(this)
		}
		close() {}
	}
	vi.stubGlobal("EventSource", FixtureSource)
	let checking = false
	let bodyCancelled = false
	const probes: Array<AbortSignal | null | undefined> = []
	vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
		const url = new URL(input, "https://dashboard.test")
		if (url.pathname === eventsPath) {
			return Response.json({ data: [], next_page: null })
		}
		if (checking && url.pathname === eventsPath + "/stream" && init?.method === "HEAD") {
			probes.push(init?.signal)
			expect(init?.mode).toBe("same-origin")
			return new Response(
				new ReadableStream({
					cancel: () => {
						bodyCancelled = true
					},
				}),
				{ status: 401 },
			)
		}
		return Response.json(session)
	})
	const startingPath = `/sessions/${id}?details=true&from=${encodeURIComponent(from)}`
	const page = await mountView(startingPath, (container) =>
		BrowserHost.mountEffect(SessionDetail, { sessionId: id, details: "true", from }, container),
	)
	try {
		await waitFor(() => expect(sources).toHaveLength(1), { timeout: 5000 })
		const [source] = sources
		if (source === undefined) {
			throw new Error("The session did not open its event stream.")
		}
		checking = true
		source.readyState = 2
		await flush(() => {
			source.dispatchEvent(new Event("error"))
			source.dispatchEvent(new Event("error"))
		})
		await waitFor(() => {
			const location = new URL(page.location().url, "https://dashboard.test")
			expect(location.pathname).toBe("/sign-in")
			expect(location.searchParams.get("redirect")).toBe(startingPath)
		})
		expect(probes).toHaveLength(1)
		expect(bodyCancelled).toBe(true)
		expect(probes[0]).toBeInstanceOf(AbortSignal)
		expect(sources).toHaveLength(1)
	} finally {
		await page.unmount()
	}
})

it("keeps a live message when the Session snapshot is refreshed", async () => {
	let source: LiveSource | undefined
	class FixtureSource extends LiveSource {
		constructor() {
			super()
			source = this
		}
	}
	vi.stubGlobal("EventSource", FixtureSource)
	let title = "Triage"
	let historyReads = 0
	serve(
		() => {
			historyReads++
			return Response.json({ data: [], next_page: null })
		},
		() => ({ ...session, title }),
	)
	const page = await open()
	try {
		await waitFor(() => expect(source).toBeDefined())
		const send = (event: JsonSessionEvent) =>
			source?.dispatchEvent(new MessageEvent(event.type, { data: JSON.stringify(event) }))
		await flush(() =>
			send({
				id: "evt_live",
				seq: 1,
				type: "agent.message",
				created_at: at,
				processed_at: at,
				content: [{ type: "text", text: "Live message" }],
			}),
		)
		await page.findByText("Live message")
		title = "Updated session"
		await flush(() => send({ ...idle, seq: 2, stop_reason: { type: "end_turn" } }))
		await page.findByRole("heading", { name: title })
		expect(page.getByText("Live message")).toBeTruthy()
		expect(historyReads).toBe(1)
	} finally {
		await page.unmount()
	}
})

it("says in the tab's title that the session waits, and takes it back once it goes on", async () => {
	let source: EventTarget | undefined
	class FixtureSource extends LiveSource {
		constructor() {
			super()
			source = this
		}
	}
	vi.stubGlobal("EventSource", FixtureSource)
	let waits = true
	serve(
		() => Response.json({ data: [idle], next_page: null }),
		() => ({ ...session, requires_action: waits, status: waits ? "idle" : "running" }),
	)
	const page = await open()
	try {
		await waitFor(() => expect(document.title).toBe("Waiting on you: Triage · Checkfu"), {
			timeout: 10_000,
		})
		await waitFor(() => expect(source).toBeDefined(), { timeout: 10_000 })
		waits = false
		source?.dispatchEvent(
			new MessageEvent("session.status_running", {
				data: JSON.stringify({
					id: "evt_running",
					type: "session.status_running",
					seq: 5,
					turn: 1,
					created_at: at,
					processed_at: at,
				}),
			}),
		)
		await waitFor(() => expect(document.title).toBe("Triage · Checkfu"), { timeout: 10_000 })
	} finally {
		await page.unmount()
	}
})

it.each(["live answer", "termination", "navigation"] as const)(
	"stops the automatic search after %s while a page is pending",
	async (stop) => {
		let source: LiveSource | undefined
		class FixtureSource extends LiveSource {
			constructor() {
				super()
				source = this
			}
		}
		vi.stubGlobal("EventSource", FixtureSource)
		const pending = Promise.withResolvers<Response>()
		const requests: Array<string> = []
		serve((url) => {
			if (!url.searchParams.has("page")) {
				return Response.json({ data: [idle], next_page: "older" })
			}
			requests.push(url.toString())
			return pending.promise
		})
		const page = await open()
		try {
			await waitFor(() => expect(requests).toHaveLength(1))
			expect(requests[0]).toContain("page=older")
			if (stop === "navigation") {
				await page.unmount()
			} else {
				await waitFor(() => expect(source).toBeDefined())
				await flush(async () => {
					if (stop === "termination") {
						fireEvent.input(page.getByRole("textbox", { name: "Message" }), {
							target: { value: "Keep this reply" },
						})
						const type = "session.status_terminated"
						source?.dispatchEvent(
							new MessageEvent(type, {
								data: JSON.stringify({ ...idle, type, id: "evt_terminated", seq: 5 }),
							}),
						)
						pending.resolve(Response.json({ data: [], next_page: "much-older" }))
						return
					}
					source?.dispatchEvent(
						new MessageEvent("user.tool_confirmation", {
							data: JSON.stringify({
								id: "evt_answer",
								seq: 5,
								type: "user.tool_confirmation",
								created_at: at,
								processed_at: at,
								tool_use_id: "tu_waiting",
								result: "allow",
							}),
						}),
					)
				})
				await waitFor(() =>
					expect(page.container.textContent).not.toContain("Loading the tool call waiting on you"),
				)
			}
			pending.resolve(Response.json({ data: [], next_page: "much-older" }))
			await settle()
			if (stop === "termination") {
				expect(page.getByRole("textbox", { name: "Unsent message" })).toHaveProperty(
					"value",
					"Keep this reply",
				)
				expect(holds.has("session-reply")).toBe(true)
			}
			expect(requests).toHaveLength(1)
		} finally {
			if (stop !== "navigation") {
				await page.unmount()
			}
		}
	},
)

const stoppingEvent = { id: "evt_stop", seq: 4, created_at: at, processed_at: at }
const spanEnd = {
	...stoppingEvent,
	type: "span.model_request_end",
	is_error: true,
	model_usage: { input_tokens: 0, output_tokens: 0 },
	model_request_start_id: "model_request_fixture",
	start_event_id: "evt_start",
} as const satisfies JsonSessionEvent

it.each([
	{ ...stoppingEvent, type: "user.interrupt" },
	{
		...stoppingEvent,
		type: "session.status_idle",
		usage: { input_tokens: 0, output_tokens: 0 },
		turn: 2,
		stop_details: null,
		stop_reason: { type: "end_turn" },
	},
	{
		...stoppingEvent,
		type: "session.error",
		error: {
			type: "model_failed",
			message: "Cannot continue.",
			retry_status: { type: "exhausted" },
		},
	},
	{ ...stoppingEvent, type: "session.status_terminated" },
	{ ...stoppingEvent, type: "session.archived" },
	spanEnd,
	{ ...spanEnd, is_error: false },
] as const satisfies ReadonlyArray<JsonSessionEvent>)(
	"clears an unfinished preview on $type and keeps stored replies",
	async (stop) => {
		const stored = {
			id: "evt_stored",
			seq: 1,
			type: "agent.message",
			created_at: at,
			processed_at: at,
			content: [{ type: "text", text: "Previously committed" }],
		} as const satisfies JsonSessionEvent
		serve(() => Response.json({ data: [stored], next_page: null }))
		let live: LiveSource | undefined
		class PreviewSource extends LiveSource {
			constructor() {
				super()
				live = this
			}
		}
		vi.stubGlobal("EventSource", PreviewSource)
		const emit = <T extends { readonly type: string }>(event: T) => {
			if (live === undefined) {
				throw new Error("The transcript did not open a live source.")
			}
			live.dispatchEvent(new MessageEvent(event.type, { data: JSON.stringify(event) }))
		}
		const page = await open()
		await page.findByText("Previously committed")
		try {
			await waitFor(() => expect(live).toBeDefined())
			await flush(async () => {
				for (const frame of previewEvents("evt_draft", "Unfinished reply")) {
					emit(frame)
				}
			})
			await page.findByText("Unfinished reply")
			await flush(async () => {
				emit({ ...stored, id: "evt_previous", seq: 2 })
			})
			await page.findByText("Unfinished reply")
			await flush(async () => {
				emit(stop)
			})
			await waitFor(() => expect(page.container.textContent).not.toContain("Unfinished reply"))
			expect(page.container.textContent).toContain("Previously committed")

			if (stop.type === "user.interrupt") {
				await flush(async () => {
					for (const frame of previewEvents("evt_next", "Next reply")) {
						emit(frame)
					}
				})
				await page.findByText("Next reply")
				await flush(async () => {
					emit({
						...stored,
						id: "evt_next",
						seq: 5,
						content: [{ type: "text", text: "Next reply" }],
					})
				})
				await waitFor(() =>
					expect(page.container.textContent?.match(/Next reply/gu)).toHaveLength(1),
				)
			}
		} finally {
			await page.unmount()
		}
	},
)

it("revalidates history on retry after a malformed continuation", async () => {
	vi.stubGlobal("EventSource", LiveSource)
	const requests: Array<string> = []
	serve((url) => {
		requests.push(url.search)
		return requests.length === 1
			? Response.json({ data: [idle], next_page: " " })
			: Response.json({ data: [], next_page: null })
	})
	const page = await open()
	await page.findByText(/invalid continuation/)
	expect(requests).toHaveLength(1)
	await click(button(page.container, "Try again"))
	await waitFor(() => expect(page.container.textContent).not.toContain("invalid continuation"))
	expect(requests).toHaveLength(2)
	expect(requests[1]).not.toContain("page=")
})

it("does not restart a search when a cursor refresh outlives navigation", async () => {
	vi.stubGlobal("EventSource", LiveSource)
	const pending = Promise.withResolvers<Response>()
	const sent: Array<string> = []
	serve((url) => {
		sent.push(url.search)
		return sent.length === 1 ? Response.json({ data: [idle], next_page: " " }) : pending.promise
	})
	const page = await open()
	await page.findByText(/invalid continuation/)
	await click(button(page.container, "Try again"))
	expect(sent).toHaveLength(2)
	await page.unmount()
	pending.resolve(Response.json({ data: [idle], next_page: "usable" }))
	await settle()
	expect(sent).toHaveLength(2)
})

it.runIf(process.env.CHECKFU_MEASURE_DASHBOARD_TRANSCRIPT === "1").each([1, 100, 1000])(
	"renders %i consecutive deltas over stored history",
	async (count) => {
		const data = Array.from(
			{ length: 500 },
			(_, i) =>
				({
					id: "evt_" + i,
					seq: 500 - i,
					type: "agent.message",
					created_at: at,
					processed_at: at,
					content: [{ type: "text", text: "Stored " + i }],
				}) as const satisfies JsonSessionEvent,
		)
		serve(() => Response.json({ data, next_page: null }))
		const live = Promise.withResolvers<LiveSource>()
		class PreviewSource extends LiveSource {
			constructor() {
				super()
				live.resolve(this)
			}
		}
		vi.stubGlobal("EventSource", PreviewSource)
		const [start, delta] = previewEvents("evt_draft", "猫")
		const frames = [start!, ...Array.from({ length: count }, () => delta!)].map(
			(frame) => new MessageEvent(frame.type, { data: JSON.stringify(frame) }),
		)
		const page = await open()
		try {
			await page.findByText("Stored 0", {}, { timeout: 15_000 })
			const source = await live.promise
			await settle()
			const started = performance.now()
			await flush(async () => {
				for (const frame of frames) {
					source.dispatchEvent(frame)
				}
			})
			await page.findByText("猫".repeat(count), {}, { timeout: 15_000 })
			process.stdout.write(JSON.stringify({ count, elapsedMs: performance.now() - started }) + "\n")
			expect(page.container.textContent).toContain("Stored 0")
		} finally {
			await page.unmount()
		}
	},
	60_000,
)

const archiveHistory = (owner: string) =>
	[
		{
			id: submittedSessionEventId(owner, "archived:123"),
			seq: 3,
			type: "session.archived",
			created_at: at,
			processed_at: at,
		},
		{
			id: submittedSessionEventId(owner, "terminated:123"),
			seq: 2,
			type: "session.status_terminated",
			created_at: at,
			processed_at: at,
		},
		{
			id: "evt_source",
			seq: 1,
			type: "agent.message",
			created_at: at,
			processed_at: at,
			content: [{ type: "text", text: "Earlier reply" }],
		},
	] as const satisfies ReadonlyArray<JsonSessionEvent>

it.each([true, false])(
	"only the current Session's archive detaches its stream (inherited %s)",
	async (inherited) => {
		const sources: Array<{ source: LiveSource; url: string }> = []
		class FixtureSource extends LiveSource {
			constructor(url: string) {
				super()
				sources.push({ source: this, url })
			}
		}
		vi.stubGlobal("EventSource", FixtureSource)
		const owner = inherited ? "sess_paging_parent" : id
		serve(
			() =>
				Response.json({
					data: archiveHistory(owner),
					next_page: null,
				}),
			() => (inherited ? session : { ...session, status: "terminated", archived_at: at }),
		)
		const page = await open()
		try {
			await page.findByText("Earlier reply")
			if (!inherited) {
				await settle()
				expect(sources).toHaveLength(0)
				return
			}
			await waitFor(() => expect(sources).toHaveLength(1))
			const [live] = sources
			if (!live) {
				throw new Error("Expected live subscription")
			}
			expect(page.getByRole("textbox", { name: "Message" })).toBeDefined()
			expect(new URL(live.url, "https://dashboard.test").searchParams.get("after")).toBe("3")
			await flush(() =>
				live.source.dispatchEvent(
					new MessageEvent("agent.message", {
						data: JSON.stringify({
							id: "evt_new",
							seq: 4,
							type: "agent.message",
							created_at: at,
							processed_at: at,
							content: [{ type: "text", text: "Fork reply" }],
						}),
					}),
				),
			)
			await page.findByText("Fork reply")
			expect(sources).toHaveLength(1)
		} finally {
			await page.unmount()
		}
	},
)

it.each(["snapshot", "history", "live"])("archive refresh with %s first", async (first) => {
	const sources: Array<LiveSource> = []
	class FixtureSource extends LiveSource {
		constructor() {
			super()
			sources.push(this)
		}
	}
	vi.stubGlobal("EventSource", FixtureSource)
	const later = Promise.withResolvers<void>()
	const data = archiveHistory(id)
	let failed = false
	let reads = 0
	const sent = stubApi(async ({ path }) => {
		const { pathname } = new URL(path, "https://dashboard.test")
		if (pathname === eventsPath) {
			if (first === "snapshot") {
				await later.promise
			}
			return { body: { data: first === "live" ? [] : data, next_page: null } }
		}
		if (pathname === "/v1/sessions/" + id) {
			reads++
			if (first === "history") {
				await later.promise
			}
			if (failed) {
				return { status: 503, body: { error: { type: "api_error", message: "Refresh failed." } } }
			}
			return { body: { ...session, requires_action: true } }
		}
		if (pathname.endsWith("/outputs")) {
			return { body: noOutputs }
		}
		return { body: session }
	})
	const page = await open()
	if (first === "history") {
		await waitFor(() => expect(sent.some(({ path }) => path.startsWith(eventsPath))).toBe(true))
		await settle()
		later.resolve()
	} else {
		await page.findByText("Waiting on you")
		await waitFor(() => expect(document.title).toBe("Waiting on you: Triage · Checkfu"))
		const field = page.getByRole("textbox", { name: "Message" })
		fireEvent.input(field, { target: { value: "Still working?" } })
		const form = field.closest("form")
		await click(button(page.container, "Archive"))
		await page.findByRole("button", { name: "Archive session" })
		if (first === "live") {
			await waitFor(() => expect(sources).toHaveLength(1))
			failed = true
			for (const event of data.toReversed()) {
				await flush(() =>
					sources[0]?.dispatchEvent(new MessageEvent(event.type, { data: JSON.stringify(event) })),
				)
			}
		} else {
			later.resolve()
		}
		await page.findByText("Earlier reply")
		await settle()
		fireEvent.keyDown(field, { key: "Enter", ctrlKey: true })
		if (form === null) {
			throw new Error("Missing message form.")
		}
		fireEvent.submit(form)
	}
	const readOnly = async () => {
		await page.findByText("Earlier reply")
		await page.findByText("Archived")
		await waitFor(() => expect(document.title).toBe("Triage · Checkfu"))
		expect(page.queryByRole("textbox", { name: "Message" })).toBeNull()
		expect(
			page.queryByRole("button", { name: /^(Rename|Archive|Archive session|Send)$/ }),
		).toBeNull()
		expect(sources).toHaveLength(first === "live" ? 1 : 0)
		expect(sent.filter(({ method }) => method !== "GET")).toEqual([])
	}
	await readOnly()
	if (first === "live") {
		await page.findByText(/Refresh failed/)
		failed = false
		await click(button(page.container, "Try again"))
		await waitFor(() => expect(page.queryByText(/Refresh failed/)).toBeNull())
		expect(reads).toBe(3)
		await readOnly()
	}
	if (first !== "history") {
		const draft = page.getByRole("textbox", { name: "Unsent message" })
		expect(draft).toHaveProperty("readOnly", true)
		expect(draft).toHaveProperty("value", "Still working?")
		expect(holds.has("session-reply")).toBe(true)
		await click(button(page.container, "Discard draft"))
		await waitFor(() => expect(holds.has("session-reply")).toBe(false))
		expect(page.queryByRole("textbox", { name: "Unsent message" })).toBeNull()
		await readOnly()
	}
})

it.each(["viewer", "failed", "member", "root"])(
	"keeps transcript navigation for %s while checking write access",
	async (role) => {
		vi.stubGlobal("EventSource", LiveSource)
		const sent = stubApi(({ path }) => {
			if (path === "/v1/auth/verify") {
				return role === "failed"
					? { status: 503, body: { error: { message: "Unavailable" } } }
					: { body: { type: "authentication_verified", ...(role === "root" ? {} : { role }) } }
			}
			if (path.startsWith(eventsPath)) {
				return {
					body: {
						data: [
							{
								id: "evt_reply",
								seq: 1,
								type: "agent.message",
								created_at: at,
								processed_at: at,
								content: [{ type: "text", text: "Read this message" }],
							},
						],
						next_page: null,
					},
				}
			}
			return { body: path.endsWith("/outputs") ? noOutputs : { ...session, status: "running" } }
		})
		const page = await open()
		try {
			await page.findByText("Read this message")
			await settle()
			const writable = role === "member" || role === "root"
			expect(Boolean(page.queryByRole("textbox", { name: "Message" }))).toBe(writable)
			for (const name of ["Rename", "Archive", "Send", "Interrupt"]) {
				expect(Boolean(page.queryByRole("button", { name })), name).toBe(writable)
			}
			for (const name of ["Copy setup", "Schedule this session"]) {
				expect(Boolean(page.queryByRole("link", { name })), name).toBe(writable)
			}
			expect(button(page.container, "Jump to latest")).toBeDefined()
			expect(sent.filter(({ method }) => method !== "GET")).toEqual([])
		} finally {
			await page.unmount()
		}
	},
)

it("keeps a reply guarded and readable when a member becomes a viewer", async () => {
	vi.stubGlobal("EventSource", LiveSource)
	let role = "member"
	stubApi(({ path }) =>
		path === "/v1/auth/verify" && role === "failed"
			? { status: 503, body: { error: { message: "Unavailable" } } }
			: {
					body:
						path === "/v1/auth/verify"
							? { type: "authentication_verified", role }
							: path.startsWith(eventsPath)
								? { data: [], next_page: null }
								: path.endsWith("/outputs")
									? noOutputs
									: session,
				},
	)
	const page = await open()
	try {
		const field = await page.findByRole("textbox", { name: "Message" })
		fireEvent.input(field, { target: { value: "My unsent reply" } })
		await waitFor(() => expect(holds.has("session-reply")).toBe(true))
		role = "viewer"
		await refreshFromVisibility()
		expect(await page.findByRole("textbox", { name: "Unsent message" })).toHaveProperty(
			"value",
			"My unsent reply",
		)
		expect(page.queryByRole("button", { name: "Send" })).toBeNull()
		expect(holds.has("session-reply")).toBe(true)
		expect(page.queryByRole("button", { name: "Retry access check" })).toBeNull()
		role = "failed"
		await refreshFromVisibility()
		const retry = await page.findByRole("button", { name: "Retry access check" })
		expect(page.queryByRole("button", { name: "Send" })).toBeNull()
		role = "member"
		await click(retry)
		expect(await page.findByRole("textbox", { name: "Message" })).toHaveProperty(
			"value",
			"My unsent reply",
		)
	} finally {
		await page.unmount()
	}
})
