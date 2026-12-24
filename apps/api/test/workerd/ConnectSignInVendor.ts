import type { FakeService } from "@checkfu/integrations/testing"
import { once } from "node:events"
import { createServer } from "node:http"
import { buffer } from "node:stream/consumers"
import { expect } from "vitest"
import { apiAt, startAlchemyDev } from "./WorkerdStack.ts"

/** Starts the connect sign-in stack with every request to `origin` answered by `vendor`, and with the session harness when `harness` names a model. */
export const startConnectSignIn = async (
	origin: string,
	vendor: (request: Request) => Promise<Response>,
	signal: AbortSignal,
	harness?: { readonly modelUrl: string },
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
	const modelUrl = harness?.modelUrl ?? "http://127.0.0.1:1"
	const worker = await startAlchemyDev(modelUrl, modelUrl, undefined, {
		oauthProviderUrl: `http://127.0.0.1:${address.port}`,
		oauthProviderOrigin: origin,
		fixture:
			harness === undefined
				? {
						config: "apps/api/test/workerd/ConnectSignInFixture.stack.ts",
						stack: "ConnectSignInFixture",
						worker: "ApiWorker",
					}
				: {
						config: "apps/api/test/workerd/ConnectSignInSessionFixture.stack.ts",
						stack: "ConnectSignInSessionFixture",
						worker: "ApiWorker",
						harness: true,
					},
		signal,
	}).catch(async (error: unknown) => {
		await closeProxy()
		throw error
	})
	const baseUrl = worker.baseUrl
	const transcript: Array<string> = []
	const cookies: Array<string> = []
	/** Opens a page in the person's browser, or in one that holds no cookies. */
	const page = async (path: string, form?: Record<string, string>, elsewhere = false) => {
		const response = await fetch(baseUrl + path, {
			method: form === undefined ? "GET" : "POST",
			redirect: "manual",
			signal,
			headers: {
				cookie: elsewhere ? "" : cookies.join("; "),
				...(form === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }),
			},
			...(form === undefined ? {} : { body: new URLSearchParams(form).toString() }),
		})
		cookies.push(...response.headers.getSetCookie().map((set) => set.split(";")[0] ?? ""))
		const body = await response.text()
		transcript.push(body, JSON.stringify([...response.headers]))
		expect(response.headers.get("cache-control")).toBe("no-store")
		return {
			status: response.status,
			body,
			location: response.headers.get("location"),
			cookie: response.headers.get("set-cookie"),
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

export type ConnectSignInStack = Awaited<ReturnType<typeof startConnectSignIn>>

interface Seen {
	readonly url: string
	readonly authorization: string | null
	readonly form: Readonly<Record<string, string>>
}

interface Issued {
	readonly access_token: string
	readonly refresh_token: string
}

// The vendor's side: every request it saw, every token pair it issued, and tokens that last
// `lifetime` seconds when one is given.
export const recorded = (
	vendor: (request: Request) => Response | Promise<Response>,
	tokenUrl: string,
	lifetime?: number,
) => {
	const seen: Array<Seen> = []
	const issued: Array<Issued> = []
	const answer = async (request: Request): Promise<Response> => {
		const text = await request.clone().text()
		seen.push({
			url: request.url,
			authorization: request.headers.get("authorization"),
			form: Object.fromEntries(new URLSearchParams(text)),
		})
		const response = await vendor(request)
		if (request.url !== tokenUrl || !response.ok) {
			return response
		}
		const tokens = (await response.json()) as Issued
		issued.push(tokens)
		return Response.json(lifetime === undefined ? tokens : { ...tokens, expires_in: lifetime })
	}
	return { seen, issued, answer }
}

interface Listed {
	readonly data: ReadonlyArray<{ readonly id: string; readonly auth: { readonly type: string } }>
}

/** Signs in on the connect page at `path` as the vendor's `credential` account. */
export const signInAt = async (
	{ page }: ConnectSignInStack,
	vendor: FakeService,
	service: string,
	origin: string,
	path: string,
	redirectUri: string,
	credential = "app",
) => {
	const shown = await page(path)
	expect(shown.status).toBe(200)
	expect(shown.csp).toContain(`form-action 'self' ${origin};`)
	const started = await page(path, { service, intent: "sign_in" })
	expect(started.status).toBe(303)
	const authorization = new URL(started.location ?? "")
	expect(authorization.searchParams.get("redirect_uri")).toBe(redirectUri)
	const callback = new URL(
		vendor.authorize(credential, authorization.searchParams).redirectUrl ?? "",
	)
	const done = await page(`${callback.pathname}${callback.search}`)
	expect(done.status, done.body).toBe(200)
	return authorization
}

/** Signs in on a fresh connect link for `vaultId` and returns the authorization request and the vault's credentials. */
export const connect = async (
	stack: ConnectSignInStack,
	vendor: FakeService,
	service: string,
	origin: string,
	vaultId: string,
	redirectUri: string,
	credential = "app",
) => {
	const { apiJson, transcript } = stack
	const link = await apiJson<{ readonly url: string }>(`/v1/vaults/${vaultId}/connect_sessions`, {
		method: "POST",
		body: { services: [service] },
	})
	const authorization = await signInAt(
		stack,
		vendor,
		service,
		origin,
		new URL(link.body.url).pathname,
		redirectUri,
		credential,
	)
	const saved = await apiJson<Listed>(`/v1/vaults/${vaultId}/credentials`)
	transcript.push(JSON.stringify(saved.body))
	return { authorization, credentials: saved.body.data }
}

/** Registers the OAuth client, opens a vault and signs in on its connect page. */
export const signIn = async (
	stack: ConnectSignInStack,
	vendor: FakeService,
	service: string,
	origin: string,
	app: { readonly clientId: string; readonly clientSecret: string },
	credential = "app",
) => {
	const { apiJson, transcript } = stack
	const client = await apiJson<{ readonly redirect_uri: string }>("/v1/oauth_clients", {
		method: "POST",
		body: { service, client_id: app.clientId, client_secret: app.clientSecret },
	})
	expect(client.status, JSON.stringify(client.body)).toBe(201)
	transcript.push(JSON.stringify(client.body))
	const vault = await apiJson<{ readonly id: string }>("/v1/vaults", {
		method: "POST",
		body: { display_name: "Workerd end user" },
	})
	const { authorization, credentials } = await connect(
		stack,
		vendor,
		service,
		origin,
		vault.body.id,
		client.body.redirect_uri,
		credential,
	)
	expect(credentials.map(({ auth }) => auth.type)).toEqual(["api_oauth"])
	return {
		authorization,
		redirectUri: client.body.redirect_uri,
		vaultId: vault.body.id,
		credentialId: credentials[0]?.id ?? "",
	}
}

interface SettledRun {
	readonly status: string
	readonly steps?: ReadonlyArray<{
		readonly node: string
		readonly exit?: string
		readonly output?: unknown
		readonly error?: { readonly type: string; readonly message: string }
	}>
}

/** One API request sent by a workflow with a vault credential, as an agent's tool call would be. */
export const runCall = async (
	stack: ConnectSignInStack,
	signal: AbortSignal,
	request: {
		readonly method: string
		readonly url: string
		readonly headers?: Readonly<Record<string, string>>
		readonly body?: string
	},
	credential: { readonly vault_id: string; readonly credential_id: string },
) => {
	const { apiJson, transcript } = stack
	const automation = await apiJson<{ readonly id: string }>("/v1/automations", {
		method: "POST",
		headers: { "idempotency-key": crypto.randomUUID() },
		body: {
			name: `Call ${request.url}`,
			start: "call",
			nodes: {
				call: { type: "http", ...request, credential, then: { out: "done", error: null } },
				done: { type: "end", result: "Called." },
			},
		},
		signal,
	})
	expect(automation.status, JSON.stringify(automation.body)).toBe(201)
	const firing = await apiJson<{ readonly id: string }>(
		`/v1/automations/${automation.body.id}/run_with_input`,
		{ method: "POST", body: { input: {} }, signal },
	)
	expect(firing.status, JSON.stringify(firing.body)).toBe(201)
	const run = () => apiJson<SettledRun>(`/v1/automation_runs/${firing.body.id}`)
	await expect
		.poll(async () => (await run()).body.status, { timeout: 60_000 })
		.not.toMatch(/^(?:queued|running)$/u)
	const settled = await run()
	const text = JSON.stringify(settled.body)
	transcript.push(text)
	return { run: settled.body, text }
}
