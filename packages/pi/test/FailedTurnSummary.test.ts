import { describe, expect, it } from "vitest"
import { HISTORY, count, setUp } from "./helpers/FailingTurns.ts"

describe("a summary made in a turn that fails", () => {
	it("is paid for once, and the session answers when the provider is back", async () => {
		const session = await setUp()
		try {
			session.provider.broken = true
			expect(await session.send(`failed-1. ${"y".repeat(15_000)}`)).toBe(false)
			const paid = session.summaries.length
			expect(paid).toBeGreaterThan(0)
			expect(await session.send("failed-2.")).toBe(false)
			expect(await session.send("failed-3.")).toBe(false)
			session.provider.broken = false
			expect(await session.send("back again.")).toBe(true)
			expect(session.summaries).toHaveLength(paid)

			const context = session.answered.at(-1)
			expect(count(context, `summary-${paid}.`)).toBe(1)
			expect(count(context, `published-${HISTORY}.`)).toBe(1)
			expect(count(context, "published-1.")).toBe(0)
			expect(count(context, "failed-")).toBe(0)
		} finally {
			await session.close()
		}
	})

	it("is dropped when it covers the failed turn's own work, and the one before it is kept", async () => {
		const session = await setUp()
		try {
			session.provider.reads = 9
			session.provider.broken = true
			expect(await session.send(`failed-1. ${"y".repeat(15_000)}`)).toBe(false)
			const own = session.summaries.findIndex((asked) => asked.includes("failed-1."))
			expect(own).toBeGreaterThan(0)

			session.provider.broken = false
			const paid = session.summaries.length
			expect(await session.send("back again.")).toBe(true)
			expect(session.summaries).toHaveLength(paid)
			const context = session.answered.at(-1)
			expect(count(context, `summary-${own}.`)).toBe(1)
			for (let index = own + 1; index <= paid; index++) {
				expect(count(context, `summary-${index}.`)).toBe(0)
			}
			expect(count(context, `published-${HISTORY}.`)).toBe(1)
			expect(count(context, "published-1.")).toBe(0)
			expect(count(context, "failed-")).toBe(0)
		} finally {
			await session.close()
		}
	})
})
