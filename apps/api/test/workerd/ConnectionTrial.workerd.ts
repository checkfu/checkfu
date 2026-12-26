import { createServer, request as httpRequest } from "node:http"
import { once } from "node:events"
import { expect, it } from "vitest"
import { requestNotes } from "./FailureTail.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { AUTH_HEADERS, sleep, startAlchemyDev } from "./WorkerdStack.ts"

const SECONDS = 150

const failure = (error: unknown) => {
	const cause = error instanceof Error ? error.cause : undefined
	return `${String(error)} ${cause instanceof Error && "code" in cause ? String(cause.code) : String(cause)}`
}

it(
	"asks the API right after a refused delivery while pages are left",
	{ timeout: 600_000, tags: ["acceptance"] },
	async ({ signal }) => {
		const provider = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "ok" }))
		const worker = await startAlchemyDev(provider.baseUrl, provider.baseUrl, undefined, {
			oauthProviderUrl: provider.baseUrl,
			signal,
			fixture: {
				config: "apps/api/test/workerd/InboundFixture.stack.ts",
				stack: "InboundFixture",
				worker: "ApiWorker",
				harness: true,
			},
		})
		try {
			const base = worker.baseUrl
			let agentId = ""
			let environmentId = ""
			const api = piSessionHelpers({
				baseUrl: () => base,
				agentId: () => agentId,
				environmentId: () => environmentId,
			})
			agentId = (
				await api.createResource<{ readonly id: string }>("/v1/agents", {
					name: "Trial",
					model: TEST_MODEL,
				})
			).id
			environmentId = (
				await api.createResource<{ readonly id: string }>("/v1/environments", { name: "Trial" })
			).id
			const session = await api.createSession()
			const automation = await api.apiJson<{ readonly id: string }>("/v1/automations", {
				method: "POST",
				headers: { "idempotency-key": crypto.randomUUID() },
				body: {
					name: "Trial",
					agent: agentId,
					environment_id: environmentId,
					initial_events: [{ type: "user.message", content: [{ type: "text", text: "Hi" }] }],
				},
			})
			expect([201, 202], JSON.stringify(automation.body)).toContain(automation.status)
			await api.pollResourceReady(`/v1/automations/${automation.body.id}`)
			const binding = await api.apiJson<{ readonly path: string }>("/v1/inbound_bindings", {
				method: "POST",
				body: {
					type: "stripe",
					event: "checkout.session.completed",
					automation_id: automation.body.id,
				},
			})
			expect(binding.status, JSON.stringify(binding.body)).toBe(201)

			const counts = new Map<string, number>()
			const count = (what: string) => counts.set(what, (counts.get(what) ?? 0) + 1)
			// Forwards for a page as the Dashboard test server does.
			const page = createServer((incoming, outgoing) => {
				void (async () => {
					const response = await fetch(
						new Request(base + (incoming.url ?? "/"), { headers: AUTH_HEADERS }),
					)
					count(`page ${response.status}`)
					outgoing.writeHead(response.status, Object.fromEntries(response.headers))
					const reader = response.body?.getReader()
					const leave = () => void reader?.cancel().catch(() => undefined)
					outgoing.once("close", leave)
					for (;;) {
						const chunk = await reader?.read()
						if (chunk === undefined || chunk.done) {
							break
						}
						outgoing.write(chunk.value)
					}
					outgoing.end()
					outgoing.off("close", leave)
				})().catch((error: unknown) => {
					count(`page ${failure(error)}`)
					outgoing.destroy()
				})
			})
			page.listen(0, "127.0.0.1")
			await once(page, "listening")
			const address = page.address()
			const port = typeof address === "object" && address !== null ? address.port : 0
			const end = performance.now() + SECONDS * 1000
			const open = () => performance.now() < end
			const visit = (path: string) => {
				const sent = httpRequest({ host: "127.0.0.1", port, path })
				sent.on("error", () => undefined)
				sent.on("response", (response) => response.on("error", () => undefined).resume())
				sent.end()
				return () => sent.destroy()
			}
			const ask = async (what: string, path: string, init: RequestInit) => {
				const result = await fetch(base + path, init).then(
					async (response) => {
						await response.text()
						return String(response.status)
					},
					(error: unknown) => failure(error),
				)
				count(`${what} ${result}`)
			}
			const deliver = (path: string) =>
				ask(path === binding.body.path ? "refused signature" : "refused endpoint", path, {
					method: "POST",
					body: JSON.stringify({ type: "checkout.session.completed", id: "evt_1" }),
					headers: {
						"stripe-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`,
					},
				})
			const journey = async () => {
				while (open()) {
					const left = [
						visit(`/v1/sessions/${session.id}/events/stream?after=0`),
						visit("/v1/inbound_bindings"),
						visit("/v1/automations"),
						visit(`/v1/sessions/${session.id}`),
					]
					await sleep(Math.random() * 400)
					await deliver(
						Math.random() < 0.5 ? binding.body.path : binding.body.path.replace(/.{6}$/u, "000000"),
					)
					for (const leave of left) {
						leave()
					}
					await Promise.all([
						ask("read after refusal", "/v1/inbound_bindings", { headers: AUTH_HEADERS }),
						ask("read after refusal", `/v1/automation_runs?automation_id=${automation.body.id}`, {
							headers: AUTH_HEADERS,
						}),
					])
					await sleep(Math.random() ** 3 * 5000)
				}
			}
			// The test process of the journeys is often busy.
			const busy = async () => {
				while (open()) {
					await sleep(700)
					const until = performance.now() + 150
					while (performance.now() < until) {
						Math.random()
					}
				}
			}
			await Promise.all([...Array.from({ length: 12 }, journey), busy()])
			// Bodies that a route refuses before it has read them.
			const large = "x".repeat(1_000_000)
			for (let round = 0; round < 40; round++) {
				await Promise.all([
					ask("1 MB with a wrong key", "/v1/agents", {
						method: "POST",
						body: large,
						headers: { authorization: "Bearer wrong", "content-type": "application/json" },
					}),
					ask("1 MB over the limit", "/v1/environments", {
						method: "POST",
						body: large,
						headers: { ...AUTH_HEADERS, "content-type": "application/json" },
					}),
					ask("1 MB file without a name", "/v1/files", {
						method: "POST",
						body: large,
						headers: { ...AUTH_HEADERS, "content-type": "application/octet-stream" },
					}),
				])
			}
			page.closeAllConnections()
			page.close()
			process.stderr.write(`\nTRIAL ${JSON.stringify(Object.fromEntries(counts), null, 1)}\n`)
			requestNotes.report("the trial", (message) => void process.stderr.write(message))
		} finally {
			await worker.stop()
			await provider.close()
		}
	},
)
