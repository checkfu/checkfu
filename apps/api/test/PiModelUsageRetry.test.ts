import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { recordHarnessUsage } from "../src/Pi/PiSession.do.ts"
import type { SessionObjectShape } from "../src/Session/SessionDoDef.ts"

it("records a model request once the session's object is back after a restart", async () => {
	let backAt: number | undefined
	const reached: Array<string> = []
	// Cloudflare breaks a stub whose object restarted: it fails every later call at once.
	const session = () => {
		let broken = false
		const answer = (method: string) => async () => {
			backAt ??= performance.now() + 100
			broken ||= performance.now() < backAt
			if (broken) {
				throw new Error("The Durable Object was reset.")
			}
			reached.push(method)
			return { ok: true }
		}
		return Cloudflare.Workers.makeRpcStub<Cloudflare.DurableObjectStub<SessionObjectShape>>({
			beginModelUsage: answer("begin"),
			settleModelUsage: answer("settle"),
		})
	}
	const usage = recordHarnessUsage(session, undefined, Effect.runPromise)
	await usage.begin({
		session_id: "sess_restarted",
		request_id: "mreq_1",
		turn: 1,
		provider: "openai",
		model: "gpt-4o-mini",
		pricing_json: "{}",
	})
	expect(reached).toEqual(["begin"])
})
