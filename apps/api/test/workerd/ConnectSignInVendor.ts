import { once } from "node:events"
import { createServer } from "node:http"
import { buffer } from "node:stream/consumers"
import { expect } from "vitest"
import { apiAt, startAlchemyDev } from "./WorkerdStack.ts"

/** Starts the connect sign-in stack with every request to `origin` answered by `vendor`. */
export const startConnectSignIn = async (
	origin: string,
	vendor: (request: Request) => Promise<Response>,
	signal: AbortSignal,
) => {
	const proxy = createServer((request, response) => {
		const run = async () => {
			const headers = new Headers()
			for (const [name, value] of Object.entries(request.headers)) {
				if (typeof value === "string" && name !== "host" && !name.startsWith("x-fixture")) {
					headers.set(name, value)
				}
			}
			const body = await buffer(request)
			const answer = await vendor(
				new Request(String(request.headers["x-fixture-provider-url"]), {
					method: request.method ?? "GET",
					headers,
					...(body.length === 0 ? {} : { body }),
				}),
			)
			response
				.writeHead(answer.status, Object.fromEntries(answer.headers))
				.end(Buffer.from(await answer.arrayBuffer()))
		}
		void run().catch((error: unknown) => {
			response.writeHead(502).end(String(error))
		})
	})
	const closeProxy = () => {
		proxy.closeAllConnections()
		return new Promise<void>((settle) => {
			proxy.close(() => settle())
		})
	}
	proxy.listen(0, "127.0.0.1")
	await once(proxy, "listening")
	const address = proxy.address()
	if (address === null || typeof address === "string") {
		await closeProxy()
		throw new Error("Missing fixture address")
	}
	const worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
		oauthProviderUrl: `http://127.0.0.1:${address.port}`,
		oauthProviderOrigin: origin,
		fixture: {
			config: "apps/api/test/workerd/ConnectSignInFixture.stack.ts",
			stack: "ConnectSignInFixture",
			worker: "ApiWorker",
		},
		signal,
	}).catch(async (error: unknown) => {
		await closeProxy()
		throw error
	})
	const baseUrl = worker.baseUrl
	const transcript: Array<string> = []
	const page = async (path: string, form?: Record<string, string>) => {
		const response = await fetch(baseUrl + path, {
			method: form === undefined ? "GET" : "POST",
			redirect: "manual",
			signal,
			...(form === undefined
				? {}
				: {
						headers: { "content-type": "application/x-www-form-urlencoded" },
						body: new URLSearchParams(form).toString(),
					}),
		})
		const body = await response.text()
		transcript.push(body, JSON.stringify([...response.headers]))
		expect(response.headers.get("cache-control")).toBe("no-store")
		return {
			status: response.status,
			body,
			location: response.headers.get("location"),
			csp: response.headers.get("content-security-policy") ?? "",
		}
	}
	return {
		baseUrl,
		...apiAt(() => baseUrl),
		page,
		transcript,
		/** Stops the stack and returns everything the pages and the Workers wrote. */
		stop: async () => {
			await Promise.all([worker.stop(), closeProxy()])
			return [...transcript, ...worker.logs].join("\n")
		},
	}
}
