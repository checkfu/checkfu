import { createServer } from "node:http"
import type { IncomingMessage } from "node:http"
import type { AddressInfo } from "node:net"
import { MAX_LIVE_AUTOMATIONS } from "@checkfu/domain/Automation"
import Checkfu from "@checkfu/sdk"
import { expect, it } from "vitest"
import { createAssistant } from "../../../../examples/assistant/src/Assistant.ts"
import type { Message } from "../../../../examples/assistant/src/Assistant.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS } from "./PiSessionStack.ts"
import { TEST_API_KEY, startAlchemyDev } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const ORIGIN = "https://assistant.example.test"
const REPLY_URL = `${ORIGIN}/replies`
const WEBHOOK_URL = `${ORIGIN}/webhooks`
const FACTS = "/mnt/memory/notes/facts.md"

// The model the journey scripts: it writes what it learns to memory, runs arithmetic on the machine,
// and builds the morning check-in from what memory holds.
const model = (request: RecordedOpenAIRequest): FakeOpenAIAction => {
	const [output] = request.toolOutputs
	const asked = request.lastUserText
	if (asked.includes("My dog is called Rex")) {
		return output === undefined
			? { kind: "tool_call", name: "write", arguments: { path: FACTS, content: "Dog: Rex\n" } }
			: { kind: "reply", text: "I will remember Rex." }
	}
	if (asked.includes("6 times 7")) {
		return output === undefined
			? { kind: "tool_call", name: "bash", arguments: { command: "echo $((6 * 7))" } }
			: { kind: "reply", text: `It is ${output.trim()}.` }
	}
	if (asked.includes("It is morning")) {
		return output === undefined
			? { kind: "tool_call", name: "read", arguments: { path: FACTS } }
			: {
					kind: "reply",
					text: `Good morning. ${output.includes("Rex") ? "How is Rex?" : "Hello."}`,
				}
	}
	return { kind: "reply", text: "Hello." }
}

const readBody = async (request: IncomingMessage) => {
	const chunks: Array<Buffer> = []
	for await (const chunk of request) {
		chunks.push(chunk as Buffer)
	}
	return Buffer.concat(chunks).toString("utf8")
}

const headersOf = (request: IncomingMessage) => {
	const headers = new Headers()
	for (const [name, value] of Object.entries(request.headers)) {
		if (typeof value === "string") {
			headers.set(name, value)
		}
	}
	return headers
}

it(
	"runs the example assistant: one conversation per person, memory across days, a scheduled check-in and a machine when needed",
	{ timeout: PI_WORKER_STARTUP_TIMEOUT_MS + 420_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const inbox: Array<Message> = []
		const deliveries = new Map<string, { body: string; headers: Headers }>()
		let sends = 0
		let failLookup = false
		const handled: Array<Promise<unknown>> = []
		const requests: Array<{ readonly target: string | null; readonly status: number }> = []
		let assistant: Awaited<ReturnType<typeof createAssistant>> | undefined
		// The product's own server. Checkfu reaches it through the fixture network: replies carry the
		// address they were sent to, and webhooks the address they target.
		const product = createServer((request, response) => {
			const work = (async () => {
				const body = await readBody(request)
				const headers = headersOf(request)
				const target =
					headers.get("x-fixture-provider-url") ?? headers.get("x-checkfu-egress-target")
				if (assistant === undefined) {
					return 503
				}
				if (target === REPLY_URL) {
					const reply = await assistant.receiveReply(
						new Request(REPLY_URL, { method: "POST", headers, body }),
					)
					if (reply === null) {
						return 401
					}
					inbox.push(reply)
					return 200
				}
				if (target === WEBHOOK_URL) {
					deliveries.set(headers.get("webhook-id") ?? "", { body, headers })
					return 200
				}
				return 404
			})()
			handled.push(work)
			void work.then(
				(status) => {
					requests.push({
						target:
							request.headers["x-fixture-provider-url"]?.toString() ??
							request.headers["x-checkfu-egress-target"]?.toString() ??
							null,
						status,
					})
					response.writeHead(status, { "content-type": "application/json" })
					response.end(JSON.stringify({ id: `product-${handled.length}` }))
				},
				(error: unknown) => {
					requests.push({ target: String(error), status: 500 })
					response.writeHead(500)
					response.end(String(error))
				},
			)
		})
		await new Promise<void>((resolve) => {
			product.listen(0, "127.0.0.1", resolve)
		})
		const { port } = product.address() as AddressInfo
		const fakeModel = await startFakeOpenAIResponsesServer(model)
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			worker = await startAlchemyDev(fakeModel.baseUrl, fakeModel.baseUrl, undefined, {
				startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
				oauthProviderUrl: `http://127.0.0.1:${port}`,
				oauthProviderOrigin: ORIGIN,
				webhookEgressUrl: `http://127.0.0.1:${port}`,
				waitForApply: true,
				signal,
				fixture: {
					config: "apps/api/test/workerd/CatalogPollingFixture.stack.ts",
					stack: "CatalogPollingFixture",
					worker: "ApiWorker",
					harness: true,
				},
			})
			const client = new Checkfu({
				apiKey: TEST_API_KEY,
				baseURL: worker.baseUrl,
				allowInsecureHttp: true,
				fetch: async (input, init) => {
					const request = new Request(input, init)
					const path = new URL(request.url).pathname
					if (failLookup && path.endsWith("/runs")) {
						return new Response(null, { status: 503 })
					}
					if (request.method === "POST" && path.endsWith("/messages")) {
						sends++
					}
					return fetch(request)
				},
			})
			assistant = await createAssistant({
				client,
				apiUrl: worker.baseUrl,
				model: TEST_MODEL,
				replyUrl: REPLY_URL,
				webhookUrl: WEBHOOK_URL,
			})
			await assistant.addUser("ada", "Europe/London")
			const said = (text: string) =>
				expect
					.poll(() => inbox.map((message) => message.text), { timeout: 120_000 })
					.toContain(text)

			// Day one: Ada tells the assistant something worth remembering.
			await assistant.send("ada", "ada-1", "My dog is called Rex.")
			await said("I will remember Rex.")
			const memories = await client.memoryStores.memories.list(assistant.memoryStoreOf("ada"))
			expect(memories.data.map((memory) => memory.path)).toContain("/facts.md")

			// A request that needs a computer starts a machine for it.
			await assistant.send("ada", "ada-2", "What is 6 times 7? Work it out on the computer.")
			await said("It is 42.")

			// Ada has one conversation, and both messages went to its one session.
			const conversations = await client.inboundChannels.listConversations(
				assistant.channelOf("ada"),
			)
			expect(conversations.data).toHaveLength(1)
			const session = await client.sessions.retrieve(conversations.data[0]?.session_id ?? "")
			expect(session.turn).toBe(2)

			// The check-in repeats at 8am in Ada's time zone and takes no Automation; the journey sends the
			// message it holds now. A separate session mounting the same memory store reads what day one
			// saved, and the result reaches Ada in her conversation.
			const checkIn = assistant.checkInOf("ada")
			const [held] = (await client.sessions.inputs.list(checkIn)).data
			expect(held).toMatchObject({
				repeat: { expression: "0 8 * * *", timezone: "Europe/London" },
			})
			expect(JSON.stringify(held?.content)).toContain("It is morning")
			expect((await client.automations.list()).data).toEqual([])
			const checkInNow = () =>
				client.sessions.events.send(checkIn, {
					events: [
						{ type: "user.message", content: [{ type: "text", text: "It is morning. Check in." }] },
					],
				})
			const checkIns = () =>
				Array.from(deliveries.values()).filter(({ body }) => body.includes(checkIn))
			await checkInNow()
			await expect.poll(() => checkIns().length, { timeout: 120_000 }).toBe(1)
			expect((await client.sessions.runs.list(checkIn)).data).toMatchObject([
				{ status: "completed", text: "Good morning. How is Rex?" },
			])
			await expect
				.poll(() => requests, { timeout: 60_000 })
				.toContainEqual({ target: WEBHOOK_URL, status: 200 })
			const [first] = checkIns()
			if (first === undefined) {
				throw new Error("No check-in delivery")
			}
			const deliver = () => assistant?.receiveWebhook(first.body, first.headers)
			failLookup = true
			await expect(deliver()).rejects.toThrow()
			failLookup = false
			expect(sends).toBe(0)
			expect(await Promise.all([deliver(), deliver()])).toEqual([true, true])
			expect(sends).toBe(1)
			expect(await deliver()).toBe(true)
			const invalid = new Headers(first.headers)
			invalid.delete("webhook-signature")
			await expect(assistant.receiveWebhook(first.body, invalid)).rejects.toThrow()
			await said("Good morning. How is Rex?")
			expect(sends).toBe(1)
			await checkInNow()
			await expect.poll(() => checkIns().length, { timeout: 120_000 }).toBe(2)
			const [, second] = checkIns()
			if (second === undefined) {
				throw new Error("No second delivery")
			}
			expect(await assistant.receiveWebhook(second.body, second.headers)).toBe(true)
			await expect
				.poll(() => inbox.filter((message) => message.text === "Good morning. How is Rex?"), {
					timeout: 60_000,
				})
				.toHaveLength(2)
			expect(sends).toBe(2)
			// The first event again, after the second check-in was posted.
			expect(await deliver()).toBe(true)
			expect(sends).toBe(2)
			// Two check-ins end before their events are handled: the newest is posted, once.
			await checkInNow()
			await expect.poll(() => checkIns().length, { timeout: 120_000 }).toBe(3)
			await checkInNow()
			await expect.poll(() => checkIns().length, { timeout: 120_000 }).toBe(4)
			const late = checkIns().slice(2)
			expect(
				await Promise.all(
					late.map(({ body, headers }) => assistant?.receiveWebhook(body, headers)),
				),
			).toEqual([true, true])
			expect(sends).toBe(3)
			expect(inbox.every((message) => message.user === "ada")).toBe(true)
			await Promise.all(handled)

			// Keep the next 8am outside the test so the extra users do not send messages.
			const zone = new Date().getUTCHours() < 9 ? "America/New_York" : "UTC"
			const sessions = new Set([checkIn])
			for (let i = 0; i < MAX_LIVE_AUTOMATIONS; i++) {
				const user = `person-${i}`
				await assistant.addUser(user, zone)
				const id = assistant.checkInOf(user)
				sessions.add(id)
				expect((await client.sessions.inputs.list(id)).data).toMatchObject([
					{ repeat: { expression: "0 8 * * *", timezone: zone } },
				])
			}
			expect(sessions.size).toBe(MAX_LIVE_AUTOMATIONS + 1)
			expect((await client.automations.list()).data).toEqual([])
		} finally {
			await worker?.stop()
			await fakeModel.close()
			product.close()
		}
	},
)
