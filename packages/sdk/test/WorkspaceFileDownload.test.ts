import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { Checkfu } from "../src/Checkfu.ts"
import { CheckfuClient } from "../src/Client.ts"

const session = "sess_download"
const path = "/workspace/out/report + 1.bin"
const commit = "c".repeat(40)
const whole = Uint8Array.from({ length: 64 }, (_, index) => index)
const config = { apiKey: "ck_test_key", baseURL: "http://localhost:1337" }

// Answers the raw endpoint as the server does: the whole file, one byte range, or 304.
const serve = (seen: Array<{ path: string | null; at: string | null; range: string | null }>) => {
	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		expect(url.pathname).toBe(`/v1/sessions/${session}/workspace/files/raw`)
		const range = request.headers.get("range")
		seen.push({ path: url.searchParams.get("path"), at: url.searchParams.get("at_commit"), range })
		if (request.headers.get("if-none-match") === '"etag"') {
			return new Response(null, { status: 304 })
		}
		const match = range === null ? null : /^bytes=(\d+)-(\d+)$/u.exec(range)
		if (match === null) {
			return new Response(whole, {
				headers: { "content-type": "application/octet-stream", etag: '"etag"' },
			})
		}
		const start = Number(match[1])
		const end = Number(match[2])
		return new Response(whole.slice(start, end + 1), {
			status: 206,
			headers: {
				"content-type": "application/octet-stream",
				"content-range": `bytes ${start}-${end}/${whole.length}`,
			},
		})
	}
	return fetch
}

describe("sessions.workspace.download (hand-written: Forge skips byte bodies)", () => {
	it("downloads a workspace file whole, by range and at an earlier commit in both facades", async () => {
		const seen: Array<{ path: string | null; at: string | null; range: string | null }> = []
		const fetch = serve(seen)
		const client = new Checkfu({ ...config, fetch })
		try {
			expect(await client.sessions.workspace.downloadBytes(session, { path })).toEqual(whole)
			const ranged = await client.sessions.workspace.download(
				session,
				{ path, at_commit: commit },
				{ headers: { Range: "bytes=10-19" } },
			)
			expect(ranged.status).toBe(206)
			expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(whole.slice(10, 20))
			expect(
				await client.sessions.workspace.downloadBytes(
					session,
					{ path },
					{ headers: { "If-None-Match": '"etag"' } },
				),
			).toEqual(new Uint8Array(0))
			expect(typeof client.sessions.workspace.readFile).toBe("function")
		} finally {
			await client.close()
		}

		const [ranged, unchanged] = await Effect.runPromise(
			Effect.gen(function* () {
				const sdk = yield* CheckfuClient
				const part = yield* sdk.sessions.workspace.download(
					session,
					{ path, at_commit: commit },
					{ headers: { Range: "bytes=0-3" }, withResponse: true },
				)
				const notModified = yield* sdk.sessions.workspace.download(
					session,
					{ path },
					{ headers: { "If-None-Match": '"etag"' } },
				)
				return [part, notModified] as const
			}).pipe(Effect.provide(CheckfuClient.layerFetch({ ...config, fetch }))),
		)
		expect(ranged.data).toEqual(whole.slice(0, 4))
		expect(ranged.status).toBe(206)
		expect(unchanged).toEqual(new Uint8Array(0))
		expect(seen).toEqual([
			{ path, at: null, range: null },
			{ path, at: commit, range: "bytes=10-19" },
			{ path, at: null, range: null },
			{ path, at: commit, range: "bytes=0-3" },
			{ path, at: null, range: null },
		])
	})

	it("refuses a range the server did not send, an idempotency key and a file over maxBytes", async () => {
		const fetch: typeof globalThis.fetch = async () =>
			new Response(whole.slice(0, 4), {
				status: 206,
				headers: { "content-range": `bytes 0-3/${whole.length}` },
			})
		const client = new Checkfu({ ...config, fetch: serve([]), maxRetries: 0 })
		const misranged = new Checkfu({ ...config, fetch, maxRetries: 0 })
		try {
			await expect(
				misranged.sessions.workspace.downloadBytes(
					session,
					{ path },
					{ headers: { Range: "bytes=8-11" } },
				),
			).rejects.toMatchObject({ _tag: "APIConnectionError", transient: false })
			await expect(
				client.sessions.workspace.downloadBytes(
					session,
					{ path },
					{ headers: { "Idempotency-Key": "key" } },
				),
			).rejects.toMatchObject({ _tag: "CheckfuConfigError" })
			await expect(
				client.sessions.workspace.downloadBytes(session, { path }, { maxBytes: 8 }),
			).rejects.toMatchObject({ _tag: "APIConnectionError" })
		} finally {
			await client.close()
			await misranged.close()
		}
		await expect(
			Effect.runPromise(
				Effect.flatMap(CheckfuClient, (sdk) =>
					sdk.sessions.workspace.download(session, { path }, { headers: { Range: "bytes=8-11" } }),
				).pipe(Effect.provide(CheckfuClient.layerFetch({ ...config, fetch, maxRetries: 0 }))),
			),
		).rejects.toMatchObject({ _tag: "APIConnectionError", transient: false })
	})

	it("keeps the server's error for a file that is not saved", async () => {
		const fetch: typeof globalThis.fetch = async () =>
			Response.json(
				{
					type: "error",
					error: { type: "not_found_error", message: "The path is not saved in the workspace." },
				},
				{ status: 404 },
			)
		const client = new Checkfu({ ...config, fetch, maxRetries: 0 })
		try {
			await expect(
				client.sessions.workspace.downloadBytes(session, { path }),
			).rejects.toMatchObject({ status: 404 })
		} finally {
			await client.close()
		}
		await expect(
			Effect.runPromise(
				Effect.flatMap(CheckfuClient, (sdk) =>
					sdk.sessions.workspace.download(session, { path }),
				).pipe(Effect.provide(CheckfuClient.layerFetch({ ...config, fetch, maxRetries: 0 }))),
			),
		).rejects.toMatchObject({ status: 404 })
	})
})
