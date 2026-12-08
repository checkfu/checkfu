import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer, serve } from "@emulators/core"
import { githubPlugin, seedFromConfig } from "@emulators/github"
import type { JsonObject } from "effect/Schema"
import { parseResponseJson } from "./WorkerdStack.ts"

const login = "checkfu-fixture"
const name = "event-routing"
const repositoryPath = `/repos/${login}/${name}`

export async function startGitHubEmulator(observeIssues?: (request: Request) => void) {
	const token = randomBytes(32).toString("base64url")
	const emulator = createServer(githubPlugin, {
		tokens: { [token]: { login, id: 1, scopes: ["repo", "admin:repo_hook"] } },
	})
	seedFromConfig(emulator.store, emulator.baseUrl, {
		users: [{ login }],
		repos: [{ owner: login, name, private: true, auto_init: true }],
	})
	const server = serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async (request) => {
			const forwarded = request.headers.get("x-fixture-provider-url")
			if (observeIssues === undefined || forwarded === null) {
				return emulator.app.fetch(request)
			}
			const target = URL.parse(forwarded)
			if (
				target === null ||
				target.origin !== "https://api.github.com" ||
				target.pathname !== repositoryPath + "/issues" ||
				(request.method !== "GET" && request.method !== "POST")
			) {
				return new Response(null, { status: 400 })
			}
			const local = new URL(target.pathname + target.search, request.url)
			const response = await emulator.app.fetch(new Request(local, request))
			observeIssues(request)
			return response
		},
	})
	try {
		if (!server.listening) {
			await once(server, "listening")
		}
		const address = server.address()
		if (address === null || typeof address === "string") {
			throw new Error("GitHub emulator did not bind a loopback port.")
		}
		const baseUrl = `http://127.0.0.1:${address.port}`
		const request = async <T>(path: string, status: number, body?: JsonObject): Promise<T> => {
			const response = await fetch(baseUrl + repositoryPath + path, {
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
			})
			if (response.status !== status) {
				throw new Error(`The GitHub emulator returned ${response.status} for ${path}.`)
			}
			return parseResponseJson<T>(
				body === undefined ? "GET" : "POST",
				path,
				status,
				await response.text(),
			)
		}
		return {
			baseUrl,
			token,
			repositoryPath,
			owner: login,
			name,
			hooks: () => request<ReadonlyArray<{ readonly id: number }>>("/hooks", 200),
			repository: () => request<{ readonly id: number }>("", 200),
			subscribe: (url: string, secret: string) =>
				request<{ readonly id: number }>("/hooks", 201, {
					name: "web",
					events: ["issues"],
					config: { url, secret, content_type: "json" },
				}),
			openIssue: (title: string, body?: string) =>
				request<{ readonly id: number; readonly number: number }>("/issues", 201, {
					title,
					...(body === undefined ? {} : { body }),
				}),
			readIssue: (number: number) =>
				request<{ readonly number: number; readonly title: string }>(`/issues/${number}`, 200),
			issues: () =>
				request<ReadonlyArray<{ readonly number: number; readonly title: string }>>("/issues", 200),
			deliveries: (hookId: number) => emulator.webhooks.getDeliveries(hookId),
			redeliver: (deliveryId: number) => emulator.webhooks.redeliver(deliveryId),
			close: () =>
				new Promise<void>((resolve) => {
					server.close(() => resolve())
					server.closeAllConnections()
				}),
		}
	} catch (error) {
		server.close()
		throw error
	}
}
