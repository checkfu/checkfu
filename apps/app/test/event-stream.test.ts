import type { JsonSessionEvent, SessionMessagePreview } from "@checkfu/sdk/client"
import { SessionEventFields } from "@checkfu/sdk/Schemas"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Effect, Fiber, Stream } from "effect"
import { watchSessionEvents } from "../src/session-event-stream.ts"
import { follow } from "../src/event-stream.ts"
import type { Connection, RetryDecision, Source } from "../src/event-stream.ts"
import { EventBatch } from "../src/event-tail.ts"
import { watchSessionActivity } from "../src/session-live.ts"
import { renderTranscript } from "./render-transcript.ts"

class FakeSource implements Source {
	readyState = 0
	closed = false
	readonly listeners = new Map<string, Array<(message: MessageEvent<string>) => void>>()
	readonly addEventListener = (type: string, listener: (message: MessageEvent<string>) => void) => {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
	}
	readonly close = () => {
		this.closed = true
	}
	emit(type: string, data = "") {
		for (const listener of this.listeners.get(type) ?? []) {
			listener(new MessageEvent(type, { data }))
		}
	}
	opened() {
		this.readyState = 1
		this.emit("open")
	}
	failed() {
		this.readyState = 2
		this.emit("error")
	}
	send(event: JsonSessionEvent) {
		this.emit(event.type, JSON.stringify(event))
	}
}

const message = (seq: number): JsonSessionEvent => ({
	id: `evt_${seq}`,
	seq,
	type: "agent.message",
	created_at: "2026-11-24T00:00:00.000Z",
	processed_at: "2026-11-24T00:00:00.000Z",
	content: [{ type: "text", text: `message ${seq}` }],
})

const harness = (mayRetry: (signal: AbortSignal) => Promise<RetryDecision>) => {
	const sources: Array<{ readonly after: number; readonly source: FakeSource }> = []
	const received: Array<number> = []
	const states: Array<Connection> = []
	const recovered = vi.fn()
	const signedOut = vi.fn()
	let newest = 7
	const stop = follow({
		open: (after) => {
			const source = new FakeSource()
			sources.push({ after, source })
			return source
		},
		cursor: () => newest,
		receive: (event) => {
			received.push(event.seq)
			newest = event.seq
		},
		mayRetry,
		connection: (state) => states.push(state),
		recovered,
		signedOut,
	})
	const latest = () => sources.at(-1)?.source ?? new FakeSource()
	return { sources, received, states, stop, latest, recovered, signedOut }
}

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

it.each([204, 401])(
	"ends the Run status stream on HEAD %i at its latest cursor",
	async (status) => {
		const sources: Array<FakeSource> = []
		vi.stubGlobal(
			"EventSource",
			class extends FakeSource {
				constructor() {
					super()
					sources.push(this)
				}
			},
		)
		const probe = vi.fn().mockResolvedValue(new Response(null, { status }))
		vi.stubGlobal("fetch", probe)
		const values: Array<number | "signed-out"> = []
		const fiber = Effect.runFork(
			watchSessionEvents<number | "signed-out">(
				"sess_1",
				7,
				(event) => event.seq,
				"signed-out",
			).pipe(
				Stream.runForEach((value) =>
					Effect.sync(() => {
						values.push(value)
					}),
				),
			),
		)
		try {
			await vi.advanceTimersByTimeAsync(0)
			const source = sources[0]!
			const close = vi.spyOn(source, "close")
			source.send(message(8))
			source.failed()
			await vi.advanceTimersByTimeAsync(1000)
			source.send(message(9))
			expect(probe).toHaveBeenCalledWith(
				"/v1/sessions/sess_1/events/stream?after=8",
				expect.objectContaining({ method: "HEAD" }),
			)
			expect(values).toEqual(status === 401 ? [8, "signed-out"] : [8])
			expect(fiber.pollUnsafe()).toBeDefined()
			expect(close).toHaveBeenCalledOnce()
			expect(sources).toHaveLength(1)
		} finally {
			await Effect.runPromise(Fiber.interrupt(fiber))
		}
	},
)

describe("following a session's events", () => {
	it("listens for every session event type the SDK defines", () => {
		const stream = harness(() => Promise.resolve("retry" as const))
		expect([...stream.latest().listeners.keys()]).toEqual(
			expect.arrayContaining(Object.keys(SessionEventFields)),
		)
		stream.stop()
	})

	it("reconnects after a server error, from the newest event seen, with growing delays", async () => {
		const stream = harness(() => Promise.resolve("retry" as const))
		stream.latest().opened()
		stream.latest().send(message(8))
		stream.latest().failed()
		await vi.advanceTimersByTimeAsync(999)
		expect(stream.sources).toHaveLength(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(stream.sources.map((each) => each.after)).toEqual([7, 8])
		stream.latest().failed()
		await vi.advanceTimersByTimeAsync(1999)
		expect(stream.sources).toHaveLength(2)
		await vi.advanceTimersByTimeAsync(1)
		expect(stream.sources).toHaveLength(3)
		stream.latest().opened()
		stream.latest().failed()
		await vi.advanceTimersByTimeAsync(1000)
		expect(stream.sources).toHaveLength(4)
	})

	it("announces recovery from a short interruption without showing a reconnect warning", async () => {
		const stream = harness(() => Promise.resolve("retry" as const))
		stream.latest().failed()
		await vi.advanceTimersByTimeAsync(1000)
		stream.latest().opened()
		expect(stream.states).toEqual(["live"])
		expect(stream.recovered).toHaveBeenCalledTimes(1)
		stream.latest().opened()
		expect(stream.recovered).toHaveBeenCalledTimes(1)
		stream.stop()
	})

	it("keeps retrying when the session check itself fails", async () => {
		const stream = harness(() => Promise.reject(new Error("offline")))
		stream.latest().failed()
		await vi.advanceTimersByTimeAsync(1000)
		expect(stream.sources).toHaveLength(2)
	})

	it("stops for good once the user is signed out", async () => {
		const stream = harness(() => Promise.resolve("signed-out" as const))
		stream.latest().failed()
		await vi.advanceTimersByTimeAsync(60_000)
		expect(stream.sources).toHaveLength(1)
		expect(stream.signedOut).toHaveBeenCalledTimes(1)
	})

	it("aborts a stalled probe and ignores stale events and authorization results", async () => {
		const stalled = Promise.withResolvers<RetryDecision>()
		const mayRetry = vi.fn((_signal: AbortSignal) => stalled.promise)
		const stream = harness(mayRetry)
		const first = stream.latest()
		first.send(message(9))
		first.failed()
		first.failed()
		expect(mayRetry).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(5000)
		expect(mayRetry.mock.calls[0]?.[0].aborted).toBe(true)
		first.send(message(10))
		first.opened()
		first.failed()
		stalled.resolve("signed-out")
		await vi.advanceTimersByTimeAsync(1000)
		expect(stream.sources.map(({ after }) => after)).toEqual([7, 9])
		expect(stream.signedOut).not.toHaveBeenCalled()
		stream.latest().opened()
		expect(stream.states).toEqual(["reconnecting", "live"])
		expect(stream.recovered).toHaveBeenCalledTimes(1)
		stream.stop()
	})

	it("cancels a held authorization check when detached", async () => {
		const stalled = Promise.withResolvers<RetryDecision>()
		const mayRetry = vi.fn((_signal: AbortSignal) => stalled.promise)
		const stream = harness(mayRetry)
		stream.latest().failed()
		stream.stop()
		expect(mayRetry.mock.calls[0]?.[0].aborted).toBe(true)
		stalled.resolve("signed-out")
		await vi.advanceTimersByTimeAsync(60_000)
		expect(stream.signedOut).not.toHaveBeenCalled()
		expect(stream.sources).toHaveLength(1)
	})

	it("reads through to the archive event after a drop, instead of stopping at the old cursor", async () => {
		const stream = harness(() => Promise.resolve("retry" as const))
		stream.latest().opened()
		stream.latest().failed()
		await vi.advanceTimersByTimeAsync(1000)
		expect(stream.sources.map((each) => each.after)).toEqual([7, 7])
		stream.latest().opened()
		stream.latest().send(message(8))
		stream.latest().send({
			id: "evt_9",
			seq: 9,
			type: "session.archived",
			created_at: "2026-11-24T00:00:00.000Z",
			processed_at: "2026-11-24T00:00:00.000Z",
		})
		await vi.advanceTimersByTimeAsync(60_000)
		expect(stream.received).toEqual([8, 9])
		expect(stream.sources).toHaveLength(2)
	})

	it("stops after the archive event without asking again", async () => {
		const mayRetry = vi.fn(() => Promise.resolve("retry" as const))
		const stream = harness(mayRetry)
		stream.latest().opened()
		stream.latest().send({
			id: "evt_9",
			seq: 9,
			type: "session.archived",
			created_at: "2026-11-24T00:00:00.000Z",
			processed_at: "2026-11-24T00:00:00.000Z",
		})
		expect(stream.latest().closed).toBe(true)
		await vi.advanceTimersByTimeAsync(60_000)
		expect(stream.sources).toHaveLength(1)
		expect(mayRetry).not.toHaveBeenCalled()
		expect(stream.received).toEqual([9])
	})

	it("says it is reconnecting only after a quiet period, and live again once open", async () => {
		const stream = harness(() => Promise.resolve("retry" as const))
		stream.latest().opened()
		stream.latest().emit("error")
		await vi.advanceTimersByTimeAsync(4999)
		expect(stream.states).toEqual(["live"])
		await vi.advanceTimersByTimeAsync(1)
		expect(stream.states).toEqual(["live", "reconnecting"])
		stream.latest().opened()
		expect(stream.states).toEqual(["live", "reconnecting", "live"])
	})

	it("opens nothing more after the view stops following", async () => {
		const stream = harness(() => Promise.resolve("retry" as const))
		stream.latest().failed()
		stream.stop()
		await vi.advanceTimersByTimeAsync(60_000)
		expect(stream.sources).toHaveLength(1)
		expect(stream.latest().closed).toBe(true)
	})
})

it.each([
	["an explicit index", 0],
	["an omitted index", undefined],
] as const)("renders the same block order with %s", async (_, firstIndex) => {
	const source = new FakeSource()
	const onPreview = vi.fn<(preview: SessionMessagePreview | undefined) => void>()
	const received: Array<number> = []
	const open = vi.fn(() => source)
	const stop = watchSessionActivity({
		batch: new EventBatch((events) => received.push(...events.map(({ seq }) => seq))),
		open,
		storedCursor: () => received.at(-1) ?? 3,
		mayRetry: () => Promise.resolve("retry" as const),
		onPreview,
		onConnection: vi.fn(),
		onSnapshotChange: vi.fn(),
		onCapture: vi.fn(),
		onRecovery: vi.fn(),
	})
	const start = (id: string) =>
		source.emit(
			"event_start",
			JSON.stringify({ type: "event_start", event: { type: "agent.message", id } }),
		)
	const delta = (event_id: string, text: string, index: number | undefined) =>
		source.emit(
			"event_delta",
			JSON.stringify({
				type: "event_delta",
				event_id,
				delta: { type: "content_delta", index, content: { type: "text", text } },
			}),
		)
	try {
		source.opened()
		start("evt_4")
		delta("evt_4", "A", firstIndex)
		delta("evt_other", "ignored", undefined)
		delta("evt_4", "B", 0)
		delta("evt_4", "C", 1)
		const preview = onPreview.mock.lastCall?.[0]
		expect(preview?.content).toEqual({
			0: { type: "text", text: "AB" },
			1: { type: "text", text: "C" },
		})
		expect(received).toEqual([])
		expect(open.mock.calls).toEqual([[3]])
		vi.useRealTimers()
		vi.unstubAllGlobals()
		expect(await renderTranscript([], { preview: preview ?? null })).toContain("ABC")

		start("evt_5")
		delta("evt_5", "B", 1)
		expect(onPreview.mock.lastCall?.[0]?.content).toEqual({ 1: { type: "text", text: "B" } })
	} finally {
		stop()
	}
})

it("replaces the preview with the saved message and resumes from that event after a drop", async () => {
	const first = new FakeSource()
	const resumed = new FakeSource()
	const open = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(resumed)
	const received: Array<number> = []
	const onPreview = vi.fn()
	const onSnapshotChange = vi.fn()
	const onCapture = vi.fn()
	const onRecovery = vi.fn()
	const stop = watchSessionActivity({
		batch: new EventBatch((events) => received.push(...events.map((event) => event.seq))),
		open,
		storedCursor: () => received.at(-1) ?? 7,
		mayRetry: () => Promise.resolve("retry" as const),
		onPreview,
		onConnection: vi.fn(),
		onSnapshotChange,
		onCapture,
		onRecovery,
	})
	first.opened()
	first.emit(
		"event_start",
		JSON.stringify({ type: "event_start", event: { type: "agent.message", id: "evt_8" } }),
	)
	first.emit(
		"event_delta",
		JSON.stringify({
			type: "event_delta",
			event_id: "evt_8",
			delta: { type: "content_delta", index: 0, content: { type: "text", text: "Working…" } },
		}),
	)
	expect(onPreview).toHaveBeenLastCalledWith({
		id: "evt_8",
		type: "agent.message",
		content: { 0: { type: "text", text: "Working…" } },
	})
	first.send(message(8))
	expect(received).toEqual([8])
	expect(onPreview).toHaveBeenLastCalledWith(undefined)
	first.failed()
	await vi.advanceTimersByTimeAsync(1000)
	expect(open.mock.calls).toEqual([[7], [8]])
	resumed.opened()
	expect(onRecovery).toHaveBeenCalledTimes(1)
	resumed.send({
		id: "evt_9",
		seq: 9,
		type: "session.status_idle",
		turn: 2,
		created_at: "2026-11-24T00:00:00.000Z",
		processed_at: "2026-11-24T00:00:00.000Z",
		stop_details: null,
		stop_reason: { type: "end_turn" },
	})
	expect(received).toEqual([8, 9])
	expect(onCapture).toHaveBeenCalledTimes(1)
	await vi.advanceTimersByTimeAsync(250)
	expect(onSnapshotChange).toHaveBeenCalledTimes(2)
	stop()
	expect(resumed.closed).toBe(true)
})

it("reads the waiting messages again when some were dropped from the queue", async () => {
	const source = new FakeSource()
	const onSnapshotChange = vi.fn()
	const stop = watchSessionActivity({
		batch: new EventBatch(() => {}),
		open: () => source,
		storedCursor: () => 7,
		mayRetry: () => Promise.resolve("retry" as const),
		onPreview: vi.fn(),
		onConnection: vi.fn(),
		onSnapshotChange,
		onCapture: vi.fn(),
		onRecovery: vi.fn(),
	})
	source.opened()
	await vi.advanceTimersByTimeAsync(250)
	onSnapshotChange.mockClear()
	source.send({
		id: "evt_8",
		seq: 8,
		type: "session.error",
		created_at: "2026-11-24T00:00:00.000Z",
		processed_at: "2026-11-24T00:00:00.000Z",
		error: {
			type: "admission_timeout",
			message: "1 message(s) waited 60 minutes for a running slot and were dropped: evt_7.",
			retry_status: { type: "exhausted" },
		},
	})
	await vi.advanceTimersByTimeAsync(250)
	expect(onSnapshotChange).toHaveBeenCalledTimes(1)
	stop()
})

it("requests output refresh only for idle reasons that save files", () => {
	const reasons = [
		[{ type: "end_turn" }, true],
		[{ type: "interrupted" }, false],
		[{ type: "retries_exhausted" }, false],
		[{ type: "budget_reached" }, true],
		[{ type: "budget_unavailable" }, true],
		[{ type: "refusal" }, true],
		[{ type: "requires_action", event_ids: ["tool_1"] }, false],
	] as const
	const source = new FakeSource()
	const received: Array<number> = []
	const onCapture = vi.fn()
	const stop = watchSessionActivity({
		batch: new EventBatch((events) => received.push(...events.map((event) => event.seq))),
		open: () => source,
		storedCursor: () => 0,
		mayRetry: () => Promise.resolve("retry"),
		onPreview: vi.fn(),
		onConnection: vi.fn(),
		onSnapshotChange: vi.fn(),
		onCapture,
		onRecovery: vi.fn(),
	})
	try {
		source.opened()
		for (const [index, [stop_reason, captures]] of reasons.entries()) {
			onCapture.mockClear()
			source.send({
				id: `evt_${index + 1}`,
				type: "session.status_idle",
				usage: { input_tokens: 0, output_tokens: 0 },
				seq: index + 1,
				turn: index + 1,
				created_at: "2026-11-24T00:00:00.000Z",
				processed_at: "2026-11-24T00:00:00.000Z",
				stop_details: null,
				stop_reason,
			})
			expect(received.at(-1)).toBe(index + 1)
			expect(onCapture, stop_reason.type).toHaveBeenCalledTimes(captures ? 1 : 0)
		}
	} finally {
		stop()
	}
})
