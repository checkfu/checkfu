interface Env {
	readonly APP: { readonly fetch: typeof fetch }
	readonly API: { readonly fetch: typeof fetch }
}

export default {
	fetch: (request: Request, env: Env): Promise<Response> => {
		const url = new URL(request.url)
		if (url.pathname === "/health") {
			return Promise.resolve(new Response("ready"))
		}
		const origin = request.headers.get("x-fixture-dashboard-origin")
		if (origin === null) {
			return env.API.fetch(request)
		}
		const logical = new URL(origin)
		if (logical.protocol !== "https:" || logical.hostname !== "dashboard.workspace.test") {
			return Promise.resolve(new Response(null, { status: 403 }))
		}
		const headers = new Headers(request.headers)
		headers.delete("x-fixture-dashboard-origin")
		return env.APP.fetch(
			new Request(new Request(logical.origin + url.pathname + url.search, request), { headers }),
		)
	},
}
