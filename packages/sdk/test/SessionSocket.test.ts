import { afterEach, describe, expect, it, vi } from "vitest"
import { ConflictError } from "../src/ErrorClasses.ts"
import { openSessionSocket } from "../src/SessionSocket.ts"
import type { SessionToolChannel } from "../src/SessionSocket.ts"
import { retryDisconnectDelayMs, serverRetryDelayMs } from "../src/SseReconnect.ts"

/** Stands in for the server: `answer` gets each frame the client sends and returns the frames to send back. */
const stubSocket = (answer: (sent: number) => ReadonlyArray<string>) => {
	class FakeSocket extends EventTarget {
		readonly url: string
		binaryType = "blob"
		readyState = 0
		#sent = 0

		constructor(url: URL) {
			super()
			this.url = url.href
			queueMicrotask(() => {
				this.readyState = 1
				this.dispatchEvent(new Event("open"))
			})
		}

		send() {
			const frames = answer(this.#sent++)
			queueMicrotask(() => {
				for (const data of frames) {
					this.dispatchEvent(new MessageEvent("message", { data }))
				}
			})
		}

		close() {
			this.readyState = 3
		}
	}
	vi.stubGlobal("WebSocket", FakeSocket)
}

describe("session socket", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("raises a refused tool result as the API error it carries and keeps the stream's request ID", async () => {
		const refused = {
			type: "error",
			error: { type: "conflict_error", message: "The call was already answered." },
			request_id: "req_refused",
		}
		stubSocket((sent) => [
			JSON.stringify(
				sent === 0
					? { status: 200, requestId: "req_stream" }
					: { ack: 409, receipt: JSON.stringify(refused) },
			),
		])
		const channels: Array<SessionToolChannel> = []
		const response = await openSessionSocket("sess_1", (channel) => {
			channels.push(channel)
		})(
			"http://localhost:1337/v1/sessions/sess_1/events/stream",
			new Headers({ authorization: "Bearer ck_test" }),
			new AbortController().signal,
		)
		try {
			expect(response.headers.get("request-id")).toBe("req_stream")
			const result = channels[0]?.submit({
				custom_tool_use_id: "call_1",
				content: [{ type: "text", text: "done" }],
				is_error: false,
			})
			await expect(result).rejects.toBeInstanceOf(ConflictError)
			await expect(result).rejects.toMatchObject({
				status: 409,
				message: "The call was already answered.",
				requestId: "req_refused",
			})
		} finally {
			await response.body?.cancel()
		}
	})
})

describe("stream reconnect waits", () => {
	it("never wait longer than a minute, whatever the attempt count or the server's retry field", () => {
		expect(retryDisconnectDelayMs(250, undefined, 3)).toBe(2000)
		expect(retryDisconnectDelayMs(250, undefined, 16)).toBe(60_000)
		expect(retryDisconnectDelayMs(250, serverRetryDelayMs(3_000_000_000), 0)).toBe(60_000)
		expect(serverRetryDelayMs(1500.7)).toBe(1500)
	})
})
