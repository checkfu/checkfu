import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { setTimeout as pause } from "node:timers/promises"
import { expect, it } from "vitest"
import type { WorkerOutput } from "./FailureTail.ts"
import { makeRequestNotes, pathWords } from "./RequestNotes.ts"

const listening = async () => {
	const server = createServer((request, response) => {
		if (request.url?.startsWith("/v1/cut") === true) {
			request.socket.resetAndDestroy()
			return
		}
		response.writeHead(request.url === "/v1/broken" ? 500 : 200).end("answer body")
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	assert.ok(typeof address === "object" && address !== null)
	return { server, url: `http://127.0.0.1:${address.port}` }
}

it("tells a cut connection and a server's 500 with the state of the connection, and no secret", async () => {
	const { server, url } = await listening()
	const logs = ["before\n"]
	const output: WorkerOutput = { stage: "unit", logs, running: true, url }
	const notes = makeRequestNotes(new Set([output]))
	const stop = notes.watch()
	try {
		const headers = { authorization: "Bearer secret-key" }
		await (await fetch(url + "/v1/agents", { headers })).text()
		await pause(120)
		await (await fetch(url + "/v1/broken", { headers })).text()
		logs.push("the error of the Worker\n")
		await expect(
			fetch(url + "/v1/cut/wh_4f9a2c7e?token=secret-query", {
				method: "POST",
				body: "secret-body",
				headers,
			}),
		).rejects.toThrow("fetch failed")

		const written: Array<string> = []
		notes.report("a failed test", (message) => written.push(message))
		const text = written.join("")
		expect(text).toMatch(
			/the server answered 500: GET http:\S+\/v1\/broken on a connection 0\.\d\d s old, idle for 0\.[1-9]\d s, after 1 earlier requests/u,
		)
		expect(text).toContain("  | before\n  | the error of the Worker")
		expect(text).toMatch(
			/no answer \((?:ECONNRESET read|UND_ERR_SOCKET)\): POST http:\S+\/v1\/cut\/\* on a connection .* after \d earlier requests/u,
		)
		expect(text).not.toMatch(/secret|wh_4f9a|answer body/u)

		notes.report("the next test", (message) => written.push(message))
		expect(written).toHaveLength(1)
	} finally {
		stop()
		server.closeAllConnections()
		server.close()
	}
})

it("writes nothing for a test that passed and keeps only plain words of a path", () => {
	const notes = makeRequestNotes(new Set())
	const written: Array<string> = []
	notes.add({ text: "the Dashboard answered 500" })
	notes.report(undefined, (message) => written.push(message))
	notes.report("later", (message) => written.push(message))
	expect(written).toEqual([])
	expect(pathWords("/v1/inbound_bindings/ibnd_12?secret=x")).toBe("/v1/inbound_bindings/*")
})

it("reports requests only inside each suite and counts a reused connection from zero", async () => {
	const { server, url } = await listening()
	const notes = makeRequestNotes(new Set())
	const broken = async () => (await fetch(url + "/v1/broken")).text()
	try {
		for (let round = 0; round < 2; round++) {
			const stop = notes.watch()
			try {
				await broken()
			} finally {
				stop()
			}
			await broken()
			const written: Array<string> = []
			notes.report("failure", (message) => written.push(message))
			expect(written.join("").match(/the server answered 500/gu)).toHaveLength(1)
			expect(written.join("")).toContain("after 0 earlier requests")
		}
	} finally {
		server.closeAllConnections()
		server.close()
	}
})
