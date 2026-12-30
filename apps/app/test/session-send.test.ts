// @vitest-environment happy-dom
import { MAX_DENY_MESSAGE_LENGTH, MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { Router } from "effect/ui"
import { BrowserHost } from "effect/ui/html"
import { fireEvent, waitFor, within } from "@testing-library/dom"
import { Effect, Exit, Layer, Scheduler, Scope } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { JsonSessionOutputs } from "../src/api.ts"
import { DASHBOARD_SCOPE_CHANGED, OTHER_KEY, OTHER_KEY_STATUS } from "../session-scope.ts"
import { CONNECTION_LOST, NO_ANSWER } from "../src/dashboard-fetch.ts"
import { readSessionImages } from "../src/effect-ui/ReadSessionImages.ts"
import { Navigate } from "../src/effect-ui/Navigation.ts"
import { DashboardRoute } from "../src/effect-ui/routes.ts"
import { SessionDetail } from "../src/pages/SessionDetail.ts"
import { button, settle, stubApi } from "./native-dom.ts"
import type { Request } from "./native-dom.ts"

// The code of the title field does not load in this file.
vi.mock("../src/pages/SessionRename.ts", () => {
	throw new Error("Failed to fetch dynamically imported module")
})

const AT = "2026-11-24T00:00:00.000Z"

const session = {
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
	metadata: {},
	mcp_server_credentials: [],
	machine_credentials: [],
	resources: [],
	usage: { input_tokens: 1, output_tokens: 1 },
	created_at: AT,
	updated_at: AT,
	archived_at: null,
}

const envelope = (seq: number) => ({ id: `evt_${seq}`, seq, created_at: AT, processed_at: AT })

const waitingOnACall = [
	{
		...envelope(3),
		type: "session.status_idle",
		turn: 1,
		stop_reason: { type: "requires_action", event_ids: ["tu_1"] },
	},
	{
		...envelope(2),
		type: "agent.mcp_tool_use",
		tool_use_id: "tu_1",
		mcp_server_name: "github",
		name: "create_issue",
		input: { title: "Broken" },
		evaluated_permission: "ask",
	},
	{
		...envelope(1),
		type: "user.message",
		content: [{ type: "text", text: "File it." }],
	},
]

const waitingOnCustomCall = [
	waitingOnACall[0],
	{
		...envelope(2),
		type: "agent.custom_tool_use",
		tool_use_id: "tu_1",
		name: "lookup",
		input: {},
	},
	waitingOnACall[2],
]

const seat = {
	method: "elicitation/create",
	params: {
		mode: "form",
		message: "Which seat?",
		requestedSchema: {
			type: "object",
			properties: { seat: { type: "string", title: "Seat" } },
			required: ["seat"],
		},
	},
}
const waitingOnServer = (requests: unknown) => [
	waitingOnACall[0],
	{
		...envelope(2),
		type: "agent.custom_tool_use",
		tool_use_id: "tu_1",
		name: "book",
		mcp_server_name: "air",
		input: { input_requests: requests },
	},
	waitingOnACall[2],
]

const waitingOnAQuestion = [
	waitingOnACall[0],
	{
		...envelope(2),
		type: "agent.custom_tool_use",
		tool_use_id: "tu_1",
		name: "ask_user",
		input: {
			question: "Which color?",
			options: [
				{ label: "Red", value: "red" },
				{ label: "Blue", value: "blue" },
			],
			allow_text: true,
		},
	},
	waitingOnACall[2],
]

const settled = [
	{ ...envelope(2), type: "session.status_idle", turn: 1, stop_reason: { type: "end_turn" } },
	{ ...envelope(1), type: "user.message", content: [{ type: "text", text: "Hello." }] },
]

class QuietEventSource extends EventTarget {
	readyState = 1
	close(): void {}
}

const open = async (
	events: ReadonlyArray<unknown>,
	firstPostFailure?: number,
	fixtures: {
		readonly files?: ReadonlyArray<unknown>
		readonly outputTurn?: number
		readonly previousEvents?: ReadonlyArray<unknown>
		readonly readOutputs?: () => JsonSessionOutputs
		readonly reply?: (request: Request) => { status?: number; body: unknown } | undefined
	} = {},
) => {
	let source: QuietEventSource | undefined
	vi.stubGlobal(
		"EventSource",
		class extends QuietEventSource {
			constructor() {
				super()
				source = this
			}
		},
	)
	let status = firstPostFailure
	const sent = stubApi((request) => {
		const reply = fixtures.reply?.(request)
		if (reply !== undefined) {
			return reply
		}
		const { method, path } = request
		if (path.endsWith("/outputs")) {
			return {
				body: fixtures.readOutputs?.() ?? {
					type: "session_outputs",
					session_id: "sesn_1",
					status: fixtures.outputTurn === undefined ? "none" : "saved",
					turn: fixtures.outputTurn ?? 0,
					reason: null,
					recorded_at: null,
					files: fixtures.files ?? [],
					skipped: [],
				},
			}
		}
		if (path.endsWith("/usage")) {
			return {
				body: {
					type: "session_usage",
					session_id: session.id,
					scope: "recorded_requests",
					requests_started: 0,
					requests_settled: 0,
					unpriced_requests: 0,
					unreported_usage_requests: 0,
					known_cost_micro_usd: null,
					recorded_since: null,
					recorded_usage: { input_tokens: 0, output_tokens: 0 },
				},
			}
		}
		if (method === "POST") {
			const failure = status
			status = undefined
			return failure === undefined
				? { body: {} }
				: {
						status: failure,
						body: { error: { type: "conflict_error", message: "Answer refused." } },
					}
		}
		if (path.includes("/events")) {
			const older = new URL(path, "https://dashboard.test").searchParams.get("page") === "older"
			return {
				body: {
					data: older ? fixtures.previousEvents : events,
					next_page: !older && fixtures.previousEvents !== undefined ? "older" : null,
				},
			}
		}
		return { body: session }
	})
	const container = document.createElement("div")
	const scope = Scope.makeUnsafe()
	document.body.append(container)
	const unmount = async () => {
		await Effect.runPromise(Scope.close(scope, Exit.void))
		container.remove()
	}
	try {
		const route = Router.memory({ routes: DashboardRoute, url: "/sessions/" + session.id })
		await Effect.runPromise(
			BrowserHost.mountEffect(SessionDetail, { sessionId: session.id }, container).pipe(
				Effect.provide(Navigate.browser.pipe(Layer.provideMerge(route))),
				Effect.provideService(Scope.Scope, scope),
				Effect.provideService(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync")),
			),
		)
		await waitFor(() =>
			expect(container.querySelector('textarea[aria-label="Message"]')).not.toBeNull(),
		)
		const stream = () =>
			waitFor(() => {
				if (source === undefined) {
					throw new Error("Session event stream is missing.")
				}
				return source
			})
		return {
			container,
			requests: sent,
			messages: () => sent.filter(({ method }) => method === "POST"),
			sendEvent: async (event: JsonSessionEvent) => {
				const connected = await stream()
				connected.dispatchEvent(new MessageEvent(event.type, { data: JSON.stringify(event) }))
			},
			reopenStream: async () => {
				const connected = await stream()
				connected.dispatchEvent(new Event("error"))
				connected.dispatchEvent(new Event("open"))
			},
			expireStream: async () => {
				const connected = await stream()
				connected.readyState = 2
				connected.dispatchEvent(new Event("error"))
			},
			sessionReads: () =>
				sent.filter(({ method, path }) => method === "GET" && path === `/v1/sessions/${session.id}`)
					.length,
			unmount,
		}
	} catch (error) {
		await unmount()
		throw error
	}
}

const message = (container: HTMLElement): HTMLTextAreaElement => {
	const field = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')
	if (field === null) {
		throw new Error(`No message field in: ${container.textContent ?? ""}`)
	}
	return field
}

const pressSubmitShortcut = (field: HTMLTextAreaElement, key: "ctrlKey" | "metaKey") =>
	fireEvent.keyDown(field, { key: "Enter", [key]: true })

const drain = () =>
	new Promise<void>((done) => {
		setTimeout(done, 0)
	})

afterEach(() => {
	vi.unstubAllGlobals()
	document.body.innerHTML = ""
})

it("protects a pending tool turn before the pause event reaches the composer", async () => {
	const page = await open(
		[{ ...envelope(1), type: "session.status_running", turn: 1 }],
		undefined,
		{
			reply: ({ path }) =>
				path === "/v1/sessions/sesn_1"
					? { body: { ...session, requires_action: true } }
					: undefined,
		},
	)
	try {
		const field = await waitFor(() => message(page.container))
		fireEvent.input(field, { target: { value: "Next" } })
		await drain()
		expect(button(page.container, "Send").disabled).toBe(true)
		expect(button(page.container, "Interrupt").disabled).toBe(false)
		expect(page.container.textContent).toContain("Waiting on you")
		pressSubmitShortcut(field, "ctrlKey")
		pressSubmitShortcut(field, "metaKey")
		await drain()
		expect(page.messages()).toEqual([])
		await page.sendEvent({
			...envelope(2),
			type: "session.status_idle",
			stop_details: null,
			turn: 1,
			stop_reason: { type: "interrupted" },
		})
		await waitFor(() => expect(button(page.container, "Send").disabled).toBe(false))
		expect(message(page.container).value).toBe("Next")
	} finally {
		await page.unmount()
	}
})

it.each([
	{ prior: 1_000_000, saved: undefined, expanded: false },
	{ prior: undefined, saved: 1_000_000, expanded: true },
])(
	"refreshes the saved spend limit with usage (history open: $expanded)",
	async ({ prior, saved, expanded }) => {
		const sessionPath = `/v1/sessions/${session.id}`
		const usagePath = `${sessionPath}/usage`
		let limit = prior
		let refuseSession = false
		const page = await open(settled, undefined, {
			reply: ({ method, path, body }) => {
				if (method === "GET" && path === sessionPath) {
					return refuseSession
						? {
								status: 503,
								body: { error: { type: "api_error", message: "Session unavailable." } },
							}
						: { body: { ...session, model_spend_limit_micro_usd: limit } }
				}
				if (path.startsWith(`${usagePath}/requests?`)) {
					return { body: { data: [], next_page: null } }
				}
				if (method === "POST" && path === sessionPath) {
					expect(body).toEqual({ model_spend_limit_micro_usd: 2_000_000 })
					limit = 2_000_000
					return { body: { ...session, model_spend_limit_micro_usd: limit } }
				}
			},
		})
		try {
			const usage = await within(page.container).findByRole(
				"region",
				{ name: "Model usage" },
				{ timeout: 5000 },
			)
			await within(usage).findByText("No metered requests yet")
			const field = () => within(usage).getByLabelText<HTMLInputElement>("Model spend limit (USD)")
			const reads = () => ({
				session: page.sessionReads(),
				summary: page.requests.filter(({ method, path }) => method === "GET" && path === usagePath)
					.length,
				history: page.requests.filter(({ path }) => path.startsWith(`${usagePath}/requests?`))
					.length,
			})
			if (expanded) {
				button(usage, "Show requests").click()
				await within(usage).findByText("No metered requests.")
			}
			expect(usage.textContent).toContain(
				prior === undefined ? "No model spend limit" : "Model spend limit $1",
			)
			button(usage, "Edit spend limit").click()
			await waitFor(() => expect(field().value).toBe(prior === undefined ? "" : "1"))
			fireEvent.input(field(), { target: { value: "1" } })
			await waitFor(() =>
				expect(button(usage, "Save spend limit").disabled).toBe(prior === 1_000_000),
			)
			await waitFor(() => expect(button(usage, "Refresh usage").disabled).toBe(false))
			const before = reads()
			limit = saved
			button(usage, "Refresh usage").click()
			await waitFor(() => expect(reads().summary).toBe(before.summary + 1))
			await waitFor(() => {
				expect(usage.textContent).toContain(
					saved === undefined ? "No model spend limit" : "Model spend limit $1",
				)
				expect(button(usage, "Save spend limit").disabled).toBe(saved === 1_000_000)
			})
			expect(field().value).toBe("1")
			expect(reads()).toEqual({
				session: before.session + 1,
				summary: before.summary + 1,
				history: before.history + (expanded ? 1 : 0),
			})
			expect(page.messages()).toHaveLength(0)

			if (expanded) {
				limit = undefined
				refuseSession = true
				await waitFor(() => expect(button(usage, "Refresh usage").disabled).toBe(false))
				const beforeFailure = reads()
				button(usage, "Refresh usage").click()
				await waitFor(() => expect(reads().session).toBe(beforeFailure.session + 1))
				await settle()
				expect(usage.textContent).toContain("Model spend limit $1")
				expect(field().value).toBe("1")
				expect(button(usage, "Save spend limit").disabled).toBe(true)
				expect(page.messages()).toHaveLength(0)
			}

			button(usage, "Cancel").click()
			await waitFor(() =>
				expect(within(usage).queryByLabelText("Model spend limit (USD)")).toBeNull(),
			)
			button(usage, "Edit spend limit").click()
			await waitFor(() => expect(field().value).toBe(saved === undefined ? "" : "1"))
			if (!expanded) {
				fireEvent.input(field(), { target: { value: "2" } })
				await waitFor(() => expect(button(usage, "Save spend limit").disabled).toBe(false))
				button(usage, "Save spend limit").click()
				await waitFor(() => expect(usage.textContent).toContain("Model spend limit $2"))
				expect(page.messages()).toHaveLength(1)
			}
		} finally {
			await page.unmount()
		}
	},
)

it("polls only the usage summary with request history open", { timeout: 12_000 }, async () => {
	const sessionPath = `/v1/sessions/${session.id}`
	const usagePath = `${sessionPath}/usage`
	const page = await open(settled, undefined, {
		reply: ({ method, path }) => {
			if (method === "GET" && path === sessionPath) {
				return { body: { ...session, status: "running" } }
			}
			if (path.startsWith(`${usagePath}/requests?`)) {
				return { body: { data: [], next_page: null } }
			}
		},
	})
	try {
		const usage = await within(page.container).findByRole(
			"region",
			{ name: "Model usage" },
			{ timeout: 5000 },
		)
		button(usage, "Show requests").click()
		await within(usage).findByText("No metered requests.")
		const summaries = () => page.requests.filter(({ path }) => path === usagePath)
		const initialSummaries = summaries().length
		await waitFor(() => expect(summaries()).toHaveLength(initialSummaries + 1), { timeout: 8000 })
		expect(page.sessionReads()).toBe(1)
		expect(
			page.requests.filter(({ path }) => path.startsWith(`${usagePath}/requests?`)),
		).toHaveLength(1)
		expect(page.messages()).toHaveLength(0)
	} finally {
		await page.unmount()
	}
})

it("keeps the session transcript usable when the server returns a malformed file", async () => {
	const page = await open(settled, undefined, { files: [null] })
	try {
		await waitFor(() => {
			expect(page.container.textContent).toContain("Hello.")
			expect(page.container.textContent).toContain("Could not load saved files.")
		})
		expect(button(page.container, "Retry files")).toBeDefined()
	} finally {
		await page.unmount()
	}
})

it("validates the entire image selection before reading bytes in order", async () => {
	const first = new File(["one"], "one.png", { type: "image/png" })
	const second = new File(["two"], "two.webp", { type: "image/webp" })
	const read = vi.spyOn(first, "stream")
	const invalid = await Effect.runPromise(
		readSessionImages([first, new File(["text"], "text.txt")], "", []),
	)
	expect(invalid.images).toEqual([])
	expect(invalid.error).toContain("Choose a PNG")
	expect(read).not.toHaveBeenCalled()
	expect(await Effect.runPromise(readSessionImages([first, second], "", []))).toEqual({
		images: [
			{ name: "one.png", mediaType: "image/png", data: "b25l" },
			{ name: "two.webp", mediaType: "image/webp", data: "dHdv" },
		],
		error: null,
	})
})

it("allows retry after an image read fails", async () => {
	const file = new File(["sample"], "retry.png", { type: "image/png" })
	vi.spyOn(file, "stream").mockReturnValueOnce(
		new ReadableStream<Uint8Array<ArrayBuffer>>({
			start(controller) {
				controller.error(new Error("unavailable"))
			},
		}),
	)
	const page = await open(settled)
	try {
		const view = within(page.container)
		button(page.container, "Attach images").click()
		const picker = await view.findByLabelText("Choose image files")
		fireEvent.change(picker, { target: { files: [file] } })
		await view.findByText("Could not read the images. Choose them again.")
		fireEvent.change(picker, { target: { files: [file] } })
		await view.findByRole("button", { name: "Remove retry.png" })
	} finally {
		await page.unmount()
	}
})

it("cancels the active image read when leaving the Session", async () => {
	const cancelled = vi.fn()
	const file = new File(["sample"], "pending.png", { type: "image/png" })
	const stream = vi
		.spyOn(file, "stream")
		.mockReturnValue(new ReadableStream<Uint8Array<ArrayBuffer>>({ cancel: cancelled }))
	const page = await open(settled)
	try {
		button(page.container, "Attach images").click()
		const picker = await within(page.container).findByLabelText("Choose image files")
		fireEvent.change(picker, { target: { files: [file] } })
		await waitFor(() => expect(stream).toHaveBeenCalledOnce())
	} finally {
		await page.unmount()
	}
	expect(cancelled).toHaveBeenCalledOnce()
})

it("can send the retained image after sign-in interrupts another file read", async () => {
	let expired = false
	const bytes = new TextEncoder().encode("fixture")
	const cancelled = vi.fn()
	const first = new File([bytes], "kept.png", { type: "image/png" })
	const second = new File([bytes], "interrupted.png", { type: "image/png" })
	const third = new File([bytes], "later.png", { type: "image/png" })
	const later = vi.spyOn(third, "stream")
	vi.spyOn(second, "stream").mockReturnValue(
		new ReadableStream<Uint8Array<ArrayBuffer>>({ cancel: cancelled }),
	)
	const page = await open(settled, undefined, {
		reply: ({ method, path }) => {
			if (path === "/auth/sign-in" && method === "POST") {
				expired = false
				return { status: 204, body: null }
			}
			if (
				expired &&
				method === "HEAD" &&
				path.startsWith(`/v1/sessions/${session.id}/events/stream?`)
			) {
				return { status: 401, body: { error: { message: "Sign in again." } } }
			}
			return undefined
		},
	})
	try {
		const view = within(page.container)
		button(page.container, "Attach images").click()
		const picker = await view.findByLabelText("Choose image files")
		fireEvent.change(picker, { target: { files: [first] } })
		await view.findByRole("button", { name: "Remove kept.png" })
		fireEvent.change(picker, { target: { files: [second, third] } })
		await view.findByText("Reading images…")
		expired = true
		await page.expireStream()
		const key = await view.findByLabelText("API key")
		fireEvent.input(key, { target: { value: "fixture-key" } })
		button(page.container, "Sign in").click()
		await view.findByRole("button", { name: "Remove kept.png" })
		expect(cancelled).toHaveBeenCalledOnce()
		expect(later).not.toHaveBeenCalled()
		await waitFor(() => expect(button(page.container, "Send").disabled).toBe(false))
		expect(view.queryByRole("button", { name: "Remove interrupted.png" })).toBeNull()
		button(page.container, "Send").click()
		await waitFor(() => {
			const submitted = page.messages().find(({ path }) => path.endsWith("/events"))
			expect(submitted?.body).toEqual({
				events: [
					{
						type: "user.message",
						content: [
							{
								type: "image",
								source: { type: "base64", media_type: "image/png", data: "Zml4dHVyZQ==" },
							},
						],
					},
				],
			})
		})
	} finally {
		await page.unmount()
	}
})

it.each(["live", "history"] as const)(
	"refreshes the Files panel after an unpriced request from %s",
	async (source) => {
		const stopped = {
			...envelope(3),
			type: "session.status_idle",
			turn: 2,
			stop_reason: { type: "budget_unavailable" },
			stop_details: null,
			usage: { input_tokens: 0, output_tokens: 0 },
		} satisfies JsonSessionEvent
		const outputsFor = (turn: number): JsonSessionOutputs => ({
			type: "session_outputs",
			session_id: session.id,
			status: "saved",
			turn,
			reason: null,
			recorded_at: AT,
			files: [
				{
					id: `file_report${turn}`,
					type: "file",
					filename: `report-${turn}.txt`,
					content_type: "text/plain",
					size: 6,
					sha256: "a".repeat(64),
					origin: {
						type: "session",
						session_id: session.id,
						turn,
						path: `report-${turn}.txt`,
					},
					created_at: AT,
					expires_at: null,
				},
			],
			skipped: [],
		})
		let outputs = outputsFor(1)
		const page = await open(source === "history" ? [stopped, ...settled] : settled, undefined, {
			readOutputs: () => outputs,
		})
		try {
			const files = within(page.container).getByRole("region", { name: "Files" })
			await within(files).findByText("report-1.txt")
			if (source === "live") {
				await page.sendEvent(stopped)
			}
			await within(files).findByText("Waiting for files from turn 2…")
			expect(files.textContent).toContain("Saved in turn 1")
			expect(files.textContent).toContain("Turn 1 · report-1.txt")
			expect(files.textContent).not.toContain("Saved in turn 2")

			outputs = outputsFor(2)
			await within(files).findByText("report-2.txt", undefined, { timeout: 2000 })
			expect(files.textContent).toContain("Saved in turn 2")
			expect(files.textContent).not.toContain("report-1.txt")
		} finally {
			await page.unmount()
		}
	},
)

it("identifies the saved turn when its reply is off-page and moves the shortcut to the reply", async () => {
	const reply = (seq: number, text: string) => ({
		...envelope(seq),
		type: "agent.message",
		content: [{ type: "text", text }],
	})
	const idle = (seq: number, turn: number) => ({
		...envelope(seq),
		type: "session.status_idle",
		turn,
		stop_reason: { type: "end_turn" },
	})
	const page = await open([idle(5, 2)], undefined, {
		outputTurn: 2,
		files: [
			{
				id: "file_report",
				type: "file",
				filename: "report.txt",
				content_type: "text/plain",
				size: 6,
				sha256: "a".repeat(64),
				origin: { type: "session", session_id: session.id, turn: 2, path: "report.txt" },
				created_at: AT,
			},
		],
		previousEvents: [
			reply(4, "Second report saved."),
			{ ...envelope(3), type: "session.status_running", turn: 2 },
			idle(2, 1),
			reply(1, "First report saved."),
		],
	})
	try {
		const transcript = within(page.container).getByRole("list", { name: "Session transcript" })
		const action = await within(transcript).findByRole("button", { name: "View files from turn 2" })
		expect(transcript.textContent).not.toContain("Second report saved.")
		action.click()
		await waitFor(() =>
			expect(document.activeElement).toBe(
				within(page.container).getByRole("region", { name: "Files" }),
			),
		)

		button(page.container, "Load earlier messages").click()
		const replyAction = await within(transcript).findByRole("button", { name: "View files" })
		expect(replyAction.closest("li")?.textContent).toContain("Second report saved.")
		expect(replyAction.closest("li")?.textContent).not.toContain("First report saved.")
		expect(within(transcript).getAllByRole("button", { name: /^View files/u })).toEqual([
			replyAction,
		])
	} finally {
		await page.unmount()
	}
})

describe("sending a message from a session's page", () => {
	it("chooses keys at submit and keeps them across keyboard retries until the body changes", async () => {
		const page = await open(settled, undefined, {
			reply: ({ method }) =>
				method === "POST"
					? { status: 503, body: { error: { type: "api_error", message: "Try again." } } }
					: undefined,
		})
		const random = vi.spyOn(crypto, "randomUUID")
		try {
			const field = message(page.container)
			const draft = async (value: string) => {
				fireEvent.input(field, { target: { value } })
				await waitFor(() => expect(button(page.container, "Send").disabled).toBe(false))
			}
			await draft("first")
			expect(random).not.toHaveBeenCalled()
			button(page.container, "Send").click()
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			await waitFor(() => expect(button(page.container, "Send").disabled).toBe(false))
			pressSubmitShortcut(field, "ctrlKey")
			await waitFor(() => expect(page.messages()).toHaveLength(2))
			await draft("different")
			pressSubmitShortcut(field, "metaKey")
			await waitFor(() => expect(page.messages()).toHaveLength(3))
			const [first, retry, changed] = page
				.messages()
				.map(({ headers }) => headers.get("idempotency-key"))
			expect(first).toBeTruthy()
			expect(retry).toBe(first)
			expect(changed).toBeTruthy()
			expect(changed).not.toBe(first)
		} finally {
			random.mockRestore()
			await page.unmount()
		}
	})

	it.each([
		["the event stream reopens", (page: Awaited<ReturnType<typeof open>>) => page.reopenStream()],
		["the browser is online again", async () => void window.dispatchEvent(new Event("online"))],
	])("takes the lost connection's notice away when %s, and keeps the draft", async (_, recover) => {
		const page = await open(settled, undefined, {
			reply: ({ method }) => {
				if (method === "POST") {
					throw new TypeError("Failed to fetch")
				}
				return undefined
			},
		})
		try {
			fireEvent.input(message(page.container), { target: { value: "still here" } })
			await waitFor(() => expect(button(page.container, "Send").disabled).toBe(false))
			button(page.container, "Send").click()
			await waitFor(() => expect(page.container.textContent).toContain(CONNECTION_LOST))
			await recover(page)
			await waitFor(() => expect(page.container.textContent).not.toContain(CONNECTION_LOST))
			expect(message(page.container).value).toBe("still here")
		} finally {
			await page.unmount()
		}
	})

	it.each([
		["an answer without an error of Checkfu's", { status: 502, body: {} }, NO_ANSWER, false],
		[
			"a refusal by the API",
			{
				status: 503,
				body: { error: { type: "api_error", message: "Workspace storage is unavailable." } },
			},
			"Workspace storage is unavailable.",
			true,
		],
	])(
		"after %s, the notice stays once the stream reopens only for a refusal",
		async (_, answer, notice, stays) => {
			const page = await open(settled, undefined, {
				reply: ({ method }) => (method === "POST" ? answer : undefined),
			})
			try {
				fireEvent.input(message(page.container), { target: { value: "still here" } })
				await waitFor(() => expect(button(page.container, "Send").disabled).toBe(false))
				button(page.container, "Send").click()
				await waitFor(() => expect(page.container.textContent).toContain(notice))
				await page.reopenStream()
				await settle()
				await waitFor(() => expect(page.container.textContent?.includes(notice)).toBe(stays))
				expect(message(page.container).value).toBe("still here")
			} finally {
				await page.unmount()
			}
		},
	)

	it("blocks an oversized follow-up from the button, form, and shortcut until corrected", async () => {
		const page = await open(settled)
		try {
			const field = message(page.container)
			const text = "x".repeat(MAX_MESSAGE_TEXT_LENGTH - 3) + "📝 "
			const long = text + "!"
			fireEvent.input(field, { target: { value: long } })
			expect(button(page.container, "Send").disabled).toBe(true)
			await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"))
			button(page.container, "Send").click()
			pressSubmitShortcut(field, "ctrlKey")
			if (field.form === null) {
				throw new Error("The follow-up form is missing.")
			}
			fireEvent.submit(field.form)
			await drain()
			expect(page.messages()).toEqual([])
			expect(field.value).toBe(long)
			fireEvent.input(field, { target: { value: text } })
			await waitFor(() => expect(button(page.container, "Send").disabled).toBe(false))
			pressSubmitShortcut(field, "ctrlKey")
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			expect(page.messages()[0]?.headers.get("idempotency-key")).toBeTruthy()
			expect(page.messages()[0]?.body).toEqual({
				events: [{ type: "user.message", content: [{ type: "text", text }] }],
			})
		} finally {
			await page.unmount()
		}
	})

	it.each(["deny", "allow", "blank"] as const)(
		"validates the normalized denial before %s",
		async (action) => {
			const page = await open(waitingOnACall)
			try {
				await waitFor(() => expect(button(page.container, "Allow").disabled).toBe(false))
				const field = within(page.container).getByRole<HTMLInputElement>("textbox", {
					name: "Reason for denying (optional)",
				})
				const text = "x".repeat(MAX_DENY_MESSAGE_LENGTH - 2) + "📝"
				fireEvent.input(field, { target: { value: text + "!" } })
				await waitFor(() => expect(field.getAttribute("aria-invalid")).toBe("true"))
				expect(button(page.container, "Deny").disabled).toBe(true)
				button(page.container, "Deny").click()
				await drain()
				expect(page.messages()).toEqual([])
				expect(field.value).toBe(text + "!")

				if (action !== "allow") {
					fireEvent.input(field, {
						target: { value: action === "blank" ? "   " : "  " + text + "  " },
					})
				}
				const buttonText = action === "allow" ? "Allow" : "Deny"
				const submit = button(page.container, buttonText)
				await waitFor(() => expect(submit.disabled).toBe(false))
				submit.click()
				await waitFor(() => expect(page.messages()).toHaveLength(1))
				expect(page.messages()[0]?.headers.get("idempotency-key")).toBeTruthy()
				await waitFor(() => expect(field.disabled).toBe(true))
				expect(page.messages()[0]?.body).toEqual({
					events: [
						{
							type: "user.tool_confirmation",
							tool_use_id: "tu_1",
							result: action === "allow" ? "allow" : "deny",
							...(action === "deny" ? { deny_message: text } : {}),
						},
					],
				})
			} finally {
				await page.unmount()
			}
		},
	)

	it("sends nothing while tool calls wait, by the button, the form or the keyboard", async () => {
		const page = await open(waitingOnACall)
		try {
			await waitFor(() =>
				expect(button(page.container, "Review tool request").disabled).toBe(false),
			)
			const field = message(page.container)
			const form = field.form
			if (form === null) {
				throw new Error("Missing message form.")
			}
			fireEvent.input(field, { target: { value: "Never mind, do something else." } })
			expect(button(page.container, "Send").disabled).toBe(true)
			button(page.container, "Send").click()
			pressSubmitShortcut(field, "ctrlKey")
			pressSubmitShortcut(field, "metaKey")
			fireEvent.submit(form)
			await drain()
			expect(page.messages()).toEqual([])
			expect(field.value).toBe("Never mind, do something else.")
		} finally {
			await page.unmount()
		}
	})

	it("closes the page of a session that ends elsewhere, though it can no longer be read", async () => {
		let deleted = false
		const page = await open(settled, undefined, {
			reply: ({ path }) =>
				deleted && path === `/v1/sessions/${session.id}`
					? { status: 404, body: { error: { type: "not_found_error", message: "Not found." } } }
					: undefined,
		})
		try {
			const view = within(page.container)
			await view.findByRole("textbox", { name: "Message" })
			await page.sendEvent({ ...envelope(3), type: "user.interrupt" })
			await view.findByText("The turn was interrupted.")
			deleted = true
			await page.sendEvent({ ...envelope(4), type: "session.status_terminated" })
			await view.findByText("Terminated")
			expect(view.queryByRole("textbox", { name: "Message" })).toBeNull()
			expect(view.queryByRole("button", { name: "Send" })).toBeNull()
		} finally {
			await page.unmount()
		}
	})

	it("lists the messages that wait behind a turn and takes one back", async () => {
		const input = (id: string, text: string) => ({
			type: "session_input",
			id,
			turn: 2,
			queued_at: AT,
			content: [{ type: "text", text }],
			scheduled_for: null,
		})
		const message = (seq: number, text: string, actor?: string) => ({
			...envelope(seq),
			processed_at: null,
			type: "user.message" as const,
			content: [{ type: "text" as const, text }],
			...(actor === undefined ? {} : { actor }),
		})
		const queue = [input("evt_3", "Then label it.")]
		let refusal: string | undefined = "It joined a turn."
		const page = await open(
			[
				message(3, "Then label it.", "ada"),
				{ ...envelope(2), type: "session.status_running", turn: 1 },
				{ ...envelope(1), type: "user.message", content: [{ type: "text", text: "File it." }] },
			],
			undefined,
			{
				reply: ({ method, path }) => {
					if (!path.includes("/inputs")) {
						return undefined
					}
					if (method === "DELETE") {
						if (refusal !== undefined) {
							const body = { error: { type: "not_found_error", message: refusal } }
							refusal = undefined
							return { status: 404, body }
						}
						queue.splice(0, 1)
						return { body: { type: "session_input_cancelled", id: "evt_3" } }
					}
					return { body: { data: queue, next_page: null } }
				},
			},
		)
		try {
			const waiting = () =>
				within(page.container).findByRole("region", { name: "Waiting messages" })
			expect((await waiting()).textContent).toContain("Then label it.Sent by ada")
			queue.push(input("evt_4", "Close the old one."))
			await page.sendEvent(message(4, "Close the old one."))
			await waitFor(async () => {
				expect((await waiting()).textContent).toContain("Close the old one.")
			})

			const takeBack = { name: "Take back: Then label it." }
			within(await waiting())
				.getByRole("button", takeBack)
				.click()
			await within(page.container).findByText("It joined a turn.")
			within(await waiting())
				.getByRole("button", takeBack)
				.click()
			await waitFor(async () => {
				expect((await waiting()).textContent).not.toContain("Then label it.")
			})
			expect((await waiting()).textContent).toContain("Close the old one.")
			expect(
				page.requests.filter(({ method }) => method === "DELETE").map(({ path }) => path),
			).toEqual(Array.from({ length: 2 }, () => `/v1/sessions/${session.id}/inputs/evt_3`))
		} finally {
			await page.unmount()
		}
	})
	it("hands a waiting message to the running turn, and offers it only for one the turn can read", async () => {
		const input = (
			id: string,
			text: string,
			more: {
				readonly queue_reason: string
				readonly content?: ReadonlyArray<unknown>
				readonly can_steer?: boolean
			},
		) => ({
			type: "session_input",
			id,
			turn: 2,
			queued_at: AT,
			content: [{ type: "text", text }],
			scheduled_for: null,
			queue_position: null,
			...more,
		})
		const queue = [
			input("evt_3", "Use the blue one.", { queue_reason: "running_turn", can_steer: true }),
			input("evt_8", "Another sender.", { queue_reason: "running_turn", can_steer: false }),
			input("evt_9", "No hint.", { queue_reason: "running_turn" }),
			input("evt_4", "Held.", { queue_reason: "held" }),
			{
				...input("evt_7", "At capacity.", { queue_reason: "running_session_limit" }),
				queue_position: 2,
			},
			input("evt_5", "Look.", {
				queue_reason: "running_turn",
				content: [
					{ type: "text", text: "Look." },
					{ type: "image", source: { type: "file", file_id: "file_1" } },
				],
			}),
		]
		let requeue = true
		let refusal: string | undefined = "The turn is another person's."
		const page = await open(
			[
				{
					...envelope(3),
					processed_at: null,
					type: "user.message",
					content: [{ type: "text", text: "Use the blue one." }],
				},
				{ ...envelope(2), type: "session.status_running", turn: 1 },
				{ ...envelope(1), type: "user.message", content: [{ type: "text", text: "File it." }] },
			],
			undefined,
			{
				reply: ({ method, path }) => {
					if (!path.includes("/inputs")) {
						return undefined
					}
					if (method === "POST") {
						if (refusal !== undefined) {
							const body = { error: { type: "conflict_error", message: refusal } }
							refusal = undefined
							return { status: 409, body }
						}
						if (requeue) {
							requeue = false
							queue.push(input("evt_6", "Next message.", { queue_reason: "held" }))
						} else {
							queue.splice(0, 1)
						}
						return { body: { type: "session_input_steered", id: "evt_3", turn: 1 } }
					}
					return { body: { data: queue, next_page: null } }
				},
			},
		)
		try {
			const waiting = () =>
				within(page.container).findByRole("region", { name: "Waiting messages" })
			await within(page.container).findByText("Held.")
			expect(
				within(await waiting()).getByText("Waiting for another message to continue."),
			).toBeDefined()
			expect(
				within(await waiting()).getByText("Waiting for a running slot · Position 2"),
			).toBeDefined()
			const sendNow = { name: /^Send now: / }
			expect(
				within(await waiting())
					.getAllByRole("button", sendNow)
					.map((shown) => shown.getAttribute("aria-label")),
			).toEqual(["Send now: Use the blue one."])
			const send = within(await waiting()).getByRole("button", sendNow)
			send.focus()
			send.click()
			await waitFor(() => expect(document.activeElement?.tagName).toBe("TEXTAREA"))
			await within(page.container).findByText("The turn is another person's.")
			within(await waiting())
				.getByRole("button", sendNow)
				.click()
			await within(page.container).findByText("Next message.")
			const returned = within(await waiting()).getByRole("button", sendNow)
			expect(returned.hasAttribute("disabled")).toBe(false)
			returned.click()
			await waitFor(async () => {
				expect(within(await waiting()).queryByRole("button", sendNow)).toBeNull()
			})
			expect(
				page.requests
					.filter(({ method, path }) => method === "POST" && path.includes("/inputs"))
					.map(({ path }) => path),
			).toEqual(Array.from({ length: 3 }, () => `/v1/sessions/${session.id}/inputs/evt_3/steer`))
		} finally {
			await page.unmount()
		}
	})
	it("says that the title field could not be loaded, and keeps the draft", async () => {
		const page = await open(settled)
		try {
			const message = page.container.querySelector<HTMLTextAreaElement>("textarea")
			if (message === null) {
				throw new Error("Missing the message box.")
			}
			fireEvent.input(message, { target: { value: "A draft" } })
			button(page.container, "Rename").click()
			const failure = await within(page.container).findByText(
				"Could not load the title field. Reload the page.",
			)
			expect(failure.getAttribute("role")).toBe("alert")
			expect(within(page.container).queryByText("Loading title field…")).toBeNull()
			expect(message.value).toBe("A draft")
		} finally {
			await page.unmount()
		}
	})
	it("shows a queued message outside the loaded history without paging backwards", async () => {
		const page = await open(
			[{ ...envelope(103), type: "session.status_running", turn: 1 }],
			undefined,
			{
				previousEvents: [
					{
						...envelope(2),
						type: "user.message",
						processed_at: null,
						content: [{ type: "text", text: "Check the logs." }],
					},
				],
				reply: ({ path }) =>
					path.includes("/inputs")
						? {
								body: {
									data: [
										{
											type: "session_input",
											id: "evt_2",
											turn: 2,
											queued_at: AT,
											content: [{ type: "text", text: "Check the logs." }],
											scheduled_for: null,
										},
									],
									next_page: null,
								},
							}
						: undefined,
			},
		)
		try {
			const region = await within(page.container).findByRole("region", { name: "Waiting messages" })
			expect(region.textContent).toContain("Check the logs.")
			expect(region.textContent).toContain("Take back")
			expect(page.requests.some(({ path }) => path.includes("page=older"))).toBe(false)
		} finally {
			await page.unmount()
		}
	})
	it("asks for no waiting messages when a turn has taken every message", async () => {
		const page = await open(settled)
		try {
			expect(page.requests.some(({ path }) => path.includes("/inputs"))).toBe(false)
		} finally {
			await page.unmount()
		}
	})
	it("locks an accepted approval and keeps its recorded answer in view", async () => {
		const page = await open(waitingOnACall)
		try {
			const allow = await within(page.container).findByRole<HTMLButtonElement>("button", {
				name: "Allow",
			})
			const card = allow.closest("details")
			const summary = card?.querySelector("summary")
			if (!card || !summary) {
				throw new Error("Missing the approval card.")
			}
			await waitFor(() => expect(allow.disabled).toBe(false))
			const previousReads = page.sessionReads()
			allow.focus()
			allow.click()
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			await waitFor(() => expect(page.sessionReads()).toBeGreaterThan(previousReads))
			await drain()
			expect(button(page.container, "Allow").disabled).toBe(true)
			expect(button(page.container, "Deny").disabled).toBe(true)
			button(page.container, "Deny").click()
			button(page.container, "Allow").click()
			await drain()
			expect(page.messages()).toHaveLength(1)
			expect(page.messages()[0]?.body).toMatchObject({
				events: [{ type: "user.tool_confirmation", tool_use_id: "tu_1", result: "allow" }],
			})
			await page.sendEvent({
				...envelope(4),
				type: "user.tool_confirmation",
				tool_use_id: "tu_1",
				result: "allow",
			})
			await waitFor(() => {
				expect(card.textContent).toContain("You allowed this call.")
				expect(card.open).toBe(true)
				expect(document.activeElement).toBe(summary)
				expect(within(card).queryByRole("button", { name: "Allow" })).toBeNull()
			})
			summary.click()
			await page.sendEvent({
				...envelope(5),
				type: "agent.mcp_tool_result",
				tool_use_id: "tu_1",
				content: [{ type: "text", text: "Recorded." }],
				is_error: false,
			})
			await waitFor(() => {
				expect(card.textContent).toContain("Recorded.")
				expect(card.open).toBe(false)
			})
		} finally {
			await page.unmount()
		}
	})

	it("allows retrying a pending answer after workspace restoration", async () => {
		let archived = true
		const page = await open(waitingOnACall, undefined, {
			reply: ({ method }) =>
				archived && method === "POST"
					? {
							status: 409,
							body: {
								error: {
									type: "conflict_error",
									code: "resource_archived",
									message: "Restore the archived workspace.",
								},
							},
						}
					: undefined,
		})
		try {
			await waitFor(() => expect(button(page.container, "Allow").disabled).toBe(false))
			button(page.container, "Allow").click()
			await waitFor(() =>
				expect(page.container.textContent).toContain("Restore the archived workspace."),
			)
			expect(page.container.textContent).not.toContain("no longer waiting")
			archived = false
			button(page.container, "Allow").click()
			await waitFor(() => expect(page.messages()).toHaveLength(2))
			expect(page.messages()[1]?.body).toEqual(page.messages()[0]?.body)
		} finally {
			await page.unmount()
		}
	})
	it("keeps a terminal refusal locked while the stream still shows approval", async () => {
		const page = await open(waitingOnACall, 409)
		try {
			await waitFor(() => expect(button(page.container, "Allow").disabled).toBe(false))
			button(page.container, "Allow").click()
			await waitFor(() =>
				expect(page.container.textContent).toContain("This call is no longer waiting"),
			)
			expect(button(page.container, "Allow").disabled).toBe(true)
			expect(button(page.container, "Deny").disabled).toBe(true)
			button(page.container, "Deny").click()
			await drain()
			expect(page.messages()).toHaveLength(1)
		} finally {
			await page.unmount()
		}
	})

	it("leaves a call answerable when the tab was opened with another key", async () => {
		const page = await open(waitingOnACall, undefined, {
			reply: ({ method }) =>
				method === "POST"
					? {
							status: OTHER_KEY_STATUS,
							body: { error: { type: DASHBOARD_SCOPE_CHANGED, message: OTHER_KEY } },
						}
					: undefined,
		})
		try {
			await waitFor(() => expect(button(page.container, "Allow").disabled).toBe(false))
			button(page.container, "Allow").click()
			await waitFor(() => expect(page.container.textContent).toContain(OTHER_KEY))
			expect(page.container.textContent).not.toContain("no longer waiting")
			await waitFor(() => expect(button(page.container, "Allow").disabled).toBe(false))
			expect(button(page.container, "Deny").disabled).toBe(false)
		} finally {
			await page.unmount()
		}
	})

	it("retries a transient approval failure with the same request key", async () => {
		const page = await open(waitingOnACall, 503)
		try {
			await waitFor(() => expect(button(page.container, "Allow").disabled).toBe(false))
			button(page.container, "Allow").click()
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			await waitFor(() => expect(button(page.container, "Allow").disabled).toBe(false))
			button(page.container, "Allow").click()
			await waitFor(() => expect(page.messages()).toHaveLength(2))
			expect(button(page.container, "Allow").disabled).toBe(true)
			const keys = page.messages().map(({ headers }) => headers.get("idempotency-key"))
			expect(keys).toHaveLength(2)
			expect(keys[0]).toBeTruthy()
			expect(keys[1]).toBe(keys[0])
		} finally {
			await page.unmount()
		}
	})

	it("keeps a submitted custom result locked for both button and form", async () => {
		const page = await open(waitingOnCustomCall)
		try {
			const result = await within(page.container).findByLabelText<HTMLTextAreaElement>("Result")
			const form = result.form
			if (form === null) {
				throw new Error("Missing custom result form.")
			}
			const previousReads = page.sessionReads()
			fireEvent.input(result, { target: { value: "Complete." } })
			fireEvent.submit(form)
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			await waitFor(() => expect(page.sessionReads()).toBeGreaterThan(previousReads))
			await drain()
			expect(button(page.container, "Send result").disabled).toBe(true)
			expect(result.disabled).toBe(true)
			expect(
				within(form).getByRole<HTMLInputElement>("checkbox", { name: "The tool failed" }).disabled,
			).toBe(true)
			fireEvent.submit(form)
			await drain()
			expect(page.messages()).toHaveLength(1)
			expect(page.messages()[0]?.body).toMatchObject({
				events: [{ type: "user.custom_tool_result", custom_tool_use_id: "tu_1" }],
			})
		} finally {
			await page.unmount()
		}
	})

	it("answers a server form with the requested fields and no application result controls", async () => {
		const page = await open(waitingOnServer({ seat }))
		try {
			const field = await within(page.container).findByLabelText<HTMLInputElement>("Seat")
			expect(page.container.textContent).toContain("Which seat?")
			expect(page.container.textContent).toContain("on air")
			expect(page.container.textContent).not.toContain("in your application")
			expect(page.container.textContent).not.toContain("input_requests")
			expect(within(page.container).queryByLabelText("Result")).toBeNull()
			expect(button(page.container, "Accept").disabled).toBe(true)
			fireEvent.input(field, { target: { value: "12A" } })
			await waitFor(() => expect(button(page.container, "Accept").disabled).toBe(false))
			button(page.container, "Accept").click()
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			expect(page.messages()[0]?.body).toEqual({
				events: [
					{
						type: "user.custom_tool_result",
						custom_tool_use_id: "tu_1",
						content: [
							{
								type: "text",
								text: JSON.stringify({ action: "accept", content: { seat: "12A" } }),
							},
						],
					},
				],
			})
		} finally {
			await page.unmount()
		}
	})
	it("keys answers to multiple server requests and keeps number and boolean values", async () => {
		const extra = {
			method: "elicitation/create",
			params: {
				message: "Add luggage?",
				requestedSchema: {
					type: "object",
					properties: {
						bags: { type: "integer", minimum: 1 },
						insured: { type: "boolean" },
						note: { type: "string" },
					},
					required: ["bags", "insured"],
				},
			},
		}
		const page = await open(waitingOnServer({ place: seat, extra }))
		try {
			const screen = within(page.container)
			fireEvent.input(await screen.findByLabelText("Seat"), { target: { value: "8B" } })
			fireEvent.input(screen.getByLabelText("bags"), { target: { value: "0" } })
			fireEvent.change(screen.getByLabelText("insured"), { target: { value: "false" } })
			await drain()
			expect(button(page.container, "Accept").disabled).toBe(true)
			fireEvent.input(screen.getByLabelText("bags"), { target: { value: "2" } })
			await waitFor(() => expect(button(page.container, "Accept").disabled).toBe(false))
			button(page.container, "Accept").click()
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			expect(page.messages()[0]?.body).toMatchObject({
				events: [
					{
						content: [
							{
								text: JSON.stringify({
									place: { action: "accept", content: { seat: "8B" } },
									extra: { action: "accept", content: { bags: 2, insured: false } },
								}),
							},
						],
					},
				],
			})
		} finally {
			await page.unmount()
		}
	})
	it("declines a server form without submitting the draft", async () => {
		const page = await open(waitingOnServer({ seat }))
		try {
			const field = await within(page.container).findByLabelText("Seat")
			fireEvent.input(field, { target: { value: "12A" } })
			await waitFor(() => expect(button(page.container, "Accept").disabled).toBe(false))
			button(page.container, "Decline").click()
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			expect(page.messages()[0]?.body).toMatchObject({
				events: [{ content: [{ text: JSON.stringify({ action: "decline" }) }] }],
			})
		} finally {
			await page.unmount()
		}
	})
	it("declines unsupported server requests without inventing a result", async () => {
		const page = await open(
			waitingOnServer({ one: { method: "elicitation/create", params: { mode: "url" } } }),
		)
		try {
			await waitFor(() => expect(page.container.textContent).toContain("Decline"))
			expect(within(page.container).queryByRole("button", { name: "Accept" })).toBeNull()
			button(page.container, "Decline").click()
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			expect(page.messages()[0]?.body).toMatchObject({
				events: [{ content: [{ text: JSON.stringify({ action: "decline" }) }] }],
			})
		} finally {
			await page.unmount()
		}
	})

	it("answers an ask_user question with the option picked and the person's words", async () => {
		const page = await open(waitingOnAQuestion)
		try {
			await waitFor(() => expect(page.container.textContent).toContain("Which color?"))
			expect(within(page.container).queryByLabelText("Result")).toBeNull()
			const blue = await within(page.container).findByLabelText<HTMLInputElement>("Blue")
			expect(blue.type).toBe("radio")
			fireEvent.click(blue)
			const words = await within(page.container).findByLabelText<HTMLTextAreaElement>(
				"Your answer (optional)",
			)
			fireEvent.input(words, { target: { value: "The darker one." } })
			await waitFor(() => expect(button(page.container, "Send answer").disabled).toBe(false))
			button(page.container, "Send answer").click()
			await waitFor(() => expect(page.messages()).toHaveLength(1))
			await waitFor(() => expect(words.disabled).toBe(true))
			expect(page.messages()[0]?.body).toEqual({
				events: [
					{
						type: "user.answer",
						question_id: "tu_1",
						selection: ["blue"],
						text: "The darker one.",
					},
				],
			})
		} finally {
			await page.unmount()
		}
	})

	it("sends by the keyboard once nothing waits", async () => {
		const page = await open(settled)
		try {
			await waitFor(() => expect(page.container.textContent).toContain("Hello."))
			const field = message(page.container)
			fireEvent.input(field, { target: { value: "Next task." } })
			pressSubmitShortcut(field, "ctrlKey")
			await waitFor(() =>
				expect(page.messages().map(({ body }) => body)).toEqual([
					{ events: [{ type: "user.message", content: [{ type: "text", text: "Next task." }] }] },
				]),
			)
		} finally {
			await page.unmount()
		}
	})
})

it("announces that a session waits for the person", async () => {
	const { container } = await open(waitingOnACall)
	const statuses = within(container).getAllByRole("status")
	expect(statuses.map(({ textContent }) => textContent)).toContain("Waiting on you")
})
