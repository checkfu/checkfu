import { once } from "node:events"
import { createServer } from "node:http"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import { makeTestServer } from "../../apps/mcp/test/helpers/McpHarness.ts"

export const withTestApi = (
	use: (url: string) => Promise<void>,
	forward?: (
		request: Request,
		apiFetch: (request: Request) => Promise<Response>,
	) => Promise<Response>,
	server: Effect.Effect<
		{ readonly apiFetch: (request: Request) => Promise<Response> },
		Effect.Error<typeof makeTestServer>,
		Scope.Scope
	> = makeTestServer,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const api = yield* server
			const listener = createServer((request, response) => {
				const abort = new AbortController()
				response.on("close", () => abort.abort())
				const dispatch = async () => {
					const chunks: Array<Buffer> = []
					for await (const chunk of request) {
						const bytes: unknown = chunk
						if (!Buffer.isBuffer(bytes)) {
							throw new Error("Expected request bytes")
						}
						chunks.push(Buffer.from(bytes))
					}
					const headers = new Headers()
					for (const [key, value] of Object.entries(request.headers)) {
						if (value !== undefined) {
							headers.set(key, Array.isArray(value) ? value.join(", ") : value)
						}
					}
					const forwarded = new Request(`http://127.0.0.1${request.url}`, {
						method: request.method ?? "GET",
						headers,
						signal: abort.signal,
						...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
					})
					const result = await (forward === undefined
						? api.apiFetch(forwarded)
						: forward(forwarded, api.apiFetch))
					response.writeHead(result.status, Object.fromEntries(result.headers))
					response.flushHeaders()
					const reader = result.body?.getReader()
					if (reader !== undefined) {
						for (;;) {
							const next = await reader.read()
							if (next.done) {
								break
							}
							response.write(next.value)
						}
					}
					response.end()
				}
				void dispatch().catch((error: unknown) =>
					response.destroy(error instanceof Error ? error : new Error(String(error))),
				)
			})
			yield* Effect.promise(async () => {
				listener.listen(0, "127.0.0.1")
				await once(listener, "listening")
			})
			yield* Effect.addFinalizer(() =>
				Effect.promise(async () => {
					await new Promise<void>((resolve, reject) => {
						listener.close((error) => {
							if (error) {
								reject(error)
							} else {
								resolve()
							}
						})
						listener.closeAllConnections()
					})
				}),
			)
			const address = listener.address()
			if (address === null || typeof address === "string") {
				throw new Error("No HTTP listener")
			}
			const url = `http://127.0.0.1:${address.port}`
			yield* Effect.promise(() => use(url))
		}).pipe(Effect.scoped),
	)
