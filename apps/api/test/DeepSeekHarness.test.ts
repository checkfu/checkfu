import { expect, it, vi } from "vitest"
import { openDeepSeek } from "../src/Harness/DeepSeek/DeepSeek.ts"
import { interruptedTurn } from "../src/Harness/HarnessTurn.ts"
import type { PiTurnRequest } from "../src/Pi/PiTurn.ts"
import { startScriptedMessagesServer } from "./workerd/ScriptedMessagesServer.ts"

const first: PiTurnRequest = {
	harness: "deepseek",
	operationId: "turn:1",
	turn: 1,
	provider: "deepseek",
	modelId: "deepseek-flash",
	system: null,
	text: "Remember this request.",
	unpublishedOperationIds: [],
}

const isEvent = (value: unknown, type: string) =>
	typeof value === "object" && value !== null && "type" in value && value.type === type

const fixture = async (
	baseUrl: string,
	put: (value: unknown) => void = () => {},
	setAlarm = async () => {},
	sync = async () => {},
) => {
	const rows = new Map<string, unknown>()
	const storage = {
		kv: {
			get: <T>(key: string) => rows.get(key) as T | undefined,
			put: (key: string, value: unknown) => {
				put(value)
				rows.set(key, structuredClone(value))
			},
		},
		setAlarm,
		sync,
		list: async <T>() => new Map<string, T>(),
		transactionSync: <T>(transaction: () => T) => transaction(),
	}
	const reopen = () =>
		openDeepSeek({
			ctx: { storage },
			first,
			workspaceTools: [],
			apiKey: "fixture",
			baseUrl,
			execute: async () => ({ content: [], isError: false }),
		})
	return { driver: await reopen(), reopen, rows }
}

it("does not publish a DeepSeek operation after cancellation while its alarm is being saved", async () => {
	const alarm = Promise.withResolvers<void>()
	const setAlarm = vi.fn(() => alarm.promise)
	const provider = await startScriptedMessagesServer(() => ({ text: "Started unexpectedly." }))
	try {
		const { driver, rows } = await fixture(provider.baseUrl, undefined, setAlarm)
		const controller = new AbortController()
		const submit = driver.submit(first, controller.signal)
		expect(setAlarm).toHaveBeenCalledOnce()
		controller.abort()
		alarm.resolve()
		await expect(submit).rejects.toMatchObject({ name: "AbortError" })
		expect(rows.has(`dsh-operation:${first.operationId}`)).toBe(false)
		expect(provider.calls).toHaveLength(0)
	} finally {
		await provider.close()
	}
})

it.each(["sync", "event write"])(
	"reopens DeepSeek from its saved log after a failed %s",
	async (failure) => {
		let ended = false
		let failed = false
		const provider = await startScriptedMessagesServer(() => ({ text: "Recorded reply." }))
		try {
			const { driver } = await fixture(
				provider.baseUrl,
				(value) => {
					if (failure === "event write" && !failed && isEvent(value, "assistant/message")) {
						failed = true
						throw new Error("Injected event write failure.")
					}
					ended ||= isEvent(value, "turn/end")
				},
				undefined,
				async () => {
					if (failure === "sync" && ended && !failed) {
						failed = true
						throw new Error("Injected flush failure.")
					}
				},
			)
			const { signal } = new AbortController()
			await driver.submit(first, signal)
			await expect(driver.settle(first, signal)).rejects.toThrow(/write failed|flush failure/u)
			await driver.submit(first, signal)
			if (failure === "sync") {
				await expect(driver.settle(first, signal)).resolves.toMatchObject({
					ok: true,
					reply: { text: "Recorded reply." },
				})
			} else {
				await expect(driver.settle(first, signal)).resolves.toEqual(interruptedTurn)
			}
			expect(provider.calls).toHaveLength(1)
			const next = { ...first, operationId: "turn:2", turn: 2, text: "Continue." }
			await driver.submit(next, signal)
			await expect(driver.settle(next, signal)).resolves.toMatchObject({
				ok: true,
				reply: { text: "Recorded reply." },
			})
			expect(provider.calls).toHaveLength(2)
		} finally {
			await provider.close()
		}
	},
)

it("omits an unpublished DeepSeek turn after reopening the stored transcript", async () => {
	const failed = {
		...first,
		turn: 2,
		operationId: "turn:2",
		text: "Unpublished input.",
		systemContext: "Unpublished system context.",
	}
	const next = {
		...first,
		turn: 3,
		operationId: "turn:3",
		text: "Continue after failure.",
		unpublishedOperationIds: [failed.operationId],
	}
	const provider = await startScriptedMessagesServer(({ body }) => {
		if (body.includes(next.text)) {
			return { text: "Continued." }
		}
		return body.includes(failed.text)
			? { redirect: "http://127.0.0.1:1/v1/messages" }
			: { text: "Published reply." }
	})
	try {
		const { driver, reopen } = await fixture(provider.baseUrl)
		const { signal } = new AbortController()
		await driver.submit(first, signal)
		await expect(driver.settle(first, signal)).resolves.toMatchObject({ ok: true })
		await driver.submit(failed, signal)
		await expect(driver.settle(failed, signal)).resolves.toMatchObject({
			ok: false,
			error: { error_type: "deepseek_turn_failed" },
		})
		const resumed = await reopen()
		await resumed.submit(next, signal)
		await expect(resumed.settle(next, signal)).resolves.toMatchObject({ ok: true })
		const continued = provider.calls.at(-1)?.body
		expect(continued).toContain(first.text)
		expect(continued).toContain("Published reply.")
		expect(continued).not.toContain(failed.text)
		expect(continued).not.toContain(failed.systemContext)

		const again = {
			...first,
			turn: 4,
			operationId: "turn:4",
			text: "Continue from the saved projection.",
		}
		const fresh = await reopen()
		await fresh.submit(again, signal)
		await expect(fresh.settle(again, signal)).resolves.toMatchObject({ ok: true })
		const restored = provider.calls.at(-1)?.body
		expect(restored).toContain(next.text)
		expect(restored).not.toContain(failed.text)
		expect(restored).not.toContain(failed.systemContext)
	} finally {
		await provider.close()
	}
})
