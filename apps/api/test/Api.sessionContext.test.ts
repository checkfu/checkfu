import type { TranscriptContext } from "@earendil-works/pi-ai"
import { extractLastUserText } from "@checkfu/pi/testing/pi"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { TenantUsageStore } from "../src/Tenant/TenantDataStores.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

type ApiFetch = Parameters<typeof sendRequest>[0]

const post = (
	apiFetch: ApiFetch,
	path: string,
	body: unknown,
	headers: Readonly<Record<string, string>> = {},
) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method: "POST",
			path,
			headers: { ...AUTH_HEADERS, ...headers },
			body,
		})
		return { status: res.status, body: (yield* Effect.promise(() => res.json())) as unknown }
	})

const ask = (apiFetch: ApiFetch, sessionId: string, prompt: string) =>
	Effect.map(
		post(apiFetch, `/v1/sessions/${sessionId}/runs`, { prompt, wait: true, timeout_ms: 10_000 }),
		({ body }) => body as { readonly status: string },
	)

const transcriptText = (context: TranscriptContext): string => JSON.stringify(context.messages)

describe("Session context", () => {
	it("lists the built-ins and the skills pinned by the session and its agent", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "ok", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const create = (path: string, body: unknown) =>
						Effect.gen(function* () {
							const result = yield* post(apiFetch, path, body)
							expect(result.status).toBe(201)
							return (result.body as { id: string }).id
						})
					const skill = (name: string, description: string) =>
						Effect.gen(function* () {
							const content = `---\nname: ${name}\ndescription: ${description}\n---\n# Steps\nRead the file.\n`
							const artifact_id = yield* create("/v1/artifacts", {
								name: `Artifact for ${name}`,
								files: [{ path: "SKILL.md", content }],
							})
							return { type: "skill", artifact_id }
						})
					const agent = yield* create("/v1/agents", {
						name: "Writer",
						model: "gpt-4o-mini",
						skills: [yield* skill("review", "Review a change.")],
					})
					const id = yield* create("/v1/sessions", {
						agent,
						resources: [yield* skill("edit", "Edit the draft.")],
					})
					const path = `/v1/sessions/${id}`
					const res = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `${path}/commands`,
						headers: AUTH_HEADERS,
					})
					expect(res.status).toBe(200)
					expect(yield* Effect.promise(() => res.json())).toEqual({
						commands: [
							{
								kind: "builtin",
								name: "compact",
								description: expect.any(String),
								route: `${path}/compact`,
							},
							{
								kind: "builtin",
								name: "reset_context",
								description: expect.any(String),
								route: `${path}/reset-context`,
							},
							{ kind: "skill", name: "edit", description: "Edit the draft." },
							{ kind: "skill", name: "review", description: "Review a change." },
						],
					})
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("retains the reset at an earlier cut of a fork", async () => {
		const contexts: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer(async (model, context) => {
			contexts.push(transcriptText(context))
			return makeAssistantReply(model, null, "Recorded answer", 4, 2)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const { id } = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${id}`
					const fork = (source: string, body: { at_seq?: number }) =>
						Effect.gen(function* () {
							const result = yield* post(apiFetch, `/v1/sessions/${source}/fork`, body)
							expect(result.status).toBe(201)
							return (result.body as { id: string }).id
						})
					yield* ask(apiFetch, id, "old details")
					expect(
						(yield* post(apiFetch, `${path}/reset-context`, { summary: "new summary" })).status,
					).toBe(200)
					yield* ask(apiFetch, id, "current question")
					const events = yield* sendRequest(apiFetch, {
						method: "GET",
						path: `${path}/events`,
						headers: AUTH_HEADERS,
					})
					const page = (yield* Effect.promise(() => events.json())) as {
						data: Array<{ seq: number }>
					}
					const at_seq = page.data.at(-1)?.seq
					if (at_seq === undefined) {
						throw new Error("Missing events")
					}
					yield* ask(apiFetch, id, "later question")
					const child = yield* fork(id, {})
					const earlier = yield* fork(child, { at_seq })
					expect((yield* ask(apiFetch, earlier, "which details?")).status).toBe("completed")
					const sent = contexts.at(-1)
					expect(sent).toContain("new summary")
					expect(sent).toContain("current question")
					expect(sent).not.toMatch(/old details|later question/u)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("starts the context over from a summary, compacts it, and keeps every event", async () => {
		const contexts: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			contexts.push(transcriptText(context))
			const asked = extractLastUserText(context)
			const reply = asked.includes("Additional focus: Keep the color.")
				? "SUMMARY: the color is green and six parts were sent."
				: `Noted: ${asked.slice(0, 40)}`
			return Promise.resolve(makeAssistantReply(model, null, reply, 4, 2))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${session.id}`

					expect(yield* post(apiFetch, `${path}/compact`, {})).toMatchObject({ status: 409 })

					expect(yield* ask(apiFetch, session.id, "The secret color is blue.")).toMatchObject({
						status: "completed",
					})
					expect(
						yield* post(apiFetch, `${path}/reset-context`, {
							summary: "The secret color is green.",
						}),
					).toEqual({
						status: 200,
						body: {
							type: "session_context_changed",
							session_id: session.id,
							change: "reset",
							changed: true,
						},
					})
					expect(yield* ask(apiFetch, session.id, "What is the secret color?")).toMatchObject({
						status: "completed",
					})
					const afterReset = contexts.at(-1) ?? ""
					expect(afterReset).toContain("The secret color is green.")
					expect(afterReset).not.toContain("blue")

					for (const part of ["one", "two", "three", "four", "five", "six"]) {
						yield* ask(apiFetch, session.id, `Part ${part}: ${"filler words ".repeat(1200)}`)
					}
					expect(
						yield* post(apiFetch, `${path}/compact`, { instructions: "Keep the color." }),
					).toMatchObject({ status: 200, body: { change: "compact", changed: true } })
					expect(yield* ask(apiFetch, session.id, "Still there?")).toMatchObject({
						status: "completed",
					})
					const afterCompact = contexts.at(-1) ?? ""
					expect(afterCompact).toContain("SUMMARY: the color is green and six parts were sent.")
					expect(afterCompact).not.toContain("Part one:")
					expect(afterCompact).toContain("Part six:")

					// A fork holds the context and gets its model with its first turn.
					const fork = yield* post(apiFetch, `${path}/fork`, {})
					expect(fork.status).toBe(201)
					const forkPath = `/v1/sessions/${(fork.body as { readonly id: string }).id}`
					expect(yield* post(apiFetch, `${forkPath}/compact`, {})).toMatchObject({
						status: 409,
						body: { error: { message: expect.stringContaining("Send it a message first.") } },
					})

					const events = yield* Effect.flatMap(
						sendRequest(apiFetch, {
							method: "GET",
							path: `${path}/events`,
							headers: AUTH_HEADERS,
						}),
						(res) =>
							Effect.promise(
								() =>
									res.json() as Promise<{
										readonly data: ReadonlyArray<{
											readonly type: string
											readonly content?: ReadonlyArray<{ readonly text?: string }>
										}>
									}>,
							),
					)
					const said = events.data
						.filter((event) => event.type === "user.message")
						.map((event) => event.content?.[0]?.text)
					expect(said.length).toBe(9)
					expect([said[0], said[1], said[2]?.slice(0, 9), said[8]]).toEqual([
						"The secret color is blue.",
						"What is the secret color?",
						"Part one:",
						"Still there?",
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("tells the model that writes a summary where the conversation had an image", async () => {
		const asked: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			asked.push(extractLastUserText(context))
			return Promise.resolve(makeAssistantReply(model, null, "It is a red square.", 4, 2))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${session.id}`
					const image = {
						type: "image",
						source: { type: "base64", media_type: "image/png", data: PNG },
					}
					const caption = { type: "text", text: "And this one?" }
					for (const [index, content] of [[image], [caption, image]].entries()) {
						const sent = yield* post(apiFetch, `${path}/events`, {
							events: [{ type: "user.message", content }],
						})
						expect(sent.status).toBe(200)
						yield* waitForSession(
							apiFetch,
							session.id,
							({ status, turn }) => status === "idle" && turn === index + 1,
						)
					}
					for (const part of ["one", "two", "three", "four", "five", "six"]) {
						yield* ask(apiFetch, session.id, `Part ${part}: ${"filler words ".repeat(1200)}`)
					}
					expect(yield* post(apiFetch, `${path}/compact`, {})).toMatchObject({
						status: 200,
						body: { changed: true },
					})
					expect(asked.at(-1)).toContain(
						"[User]: [image]\n\n[Assistant]: It is a red square.\n\n[User]: And this one?\n[image]",
					)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("counts a manual summary for the session without charging the last actor", async () => {
		const { layer, tenantClient, sessionClient, closeAll } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 10, 5),
			{ metered: true },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const session = yield* createIdleSession(fetch)
					const base = `/v1/sessions/${session.id}`
					for (let part = 1; part <= 6; part++) {
						const turn = yield* post(fetch, base + "/runs", {
							prompt: `Part ${part}: ${"filler words ".repeat(1200)}`,
							actor: part === 6 ? "bob" : "alice",
							wait: true,
							timeout_ms: 10_000,
						})
						expect(turn.body).toMatchObject({ status: "completed" })
					}
					expect(
						yield* post(fetch, base + "/compact", { instructions: "Summarize the parts." }),
					).toMatchObject({ status: 200, body: { changed: true } })
					yield* sessionClient.controllerFor(session.id).flushTenantOutbox()
					const usage = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/usage?session_id=${session.id}&group_by=actor`,
						headers: AUTH_HEADERS,
					})
					const body = yield* Effect.promise(() => usage.json())
					expect(body).toMatchObject({
						totals: { requests: 7, total_tokens: 105 },
						groups: expect.arrayContaining([
							expect.objectContaining({ key: "alice", requests: 5 }),
							expect.objectContaining({ key: "bob", requests: 1, total_tokens: 15 }),
							expect.objectContaining({ key: null, requests: 1, total_tokens: 15 }),
						]),
					})
				}).pipe(
					Effect.scoped,
					Effect.provide(
						Layer.merge(layer, TenantUsageStore.pipe(Layer.provide(tenantClient.layer))),
					),
				),
			)
		} finally {
			await closeAll()
		}
	})

	it("gives a repeated compact with the same Idempotency-Key the first result and pays for one summary", async () => {
		let summaries = 0
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			const asked = extractLastUserText(context)
			if (asked.includes("Additional focus:")) {
				summaries += 1
			}
			return Promise.resolve(makeAssistantReply(model, null, `Noted: ${asked.slice(0, 40)}`, 4, 2))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${session.id}/compact`
					const compact = (key: string, body: unknown = { instructions: "Keep the color." }) =>
						post(apiFetch, path, body, { "idempotency-key": key })
					const fill = (parts: ReadonlyArray<string>) =>
						Effect.forEach(parts, (part) =>
							ask(apiFetch, session.id, `Part ${part}: ${"filler words ".repeat(1200)}`),
						)

					// A refused request keeps no result: the same key works once the session has a context.
					expect(yield* compact("first")).toMatchObject({ status: 409 })
					yield* fill(["one", "two", "three", "four", "five", "six"])

					const both = yield* Effect.all([compact("first"), compact("first")], {
						concurrency: "unbounded",
					})
					const answer = {
						status: 200,
						body: {
							type: "session_context_changed",
							session_id: session.id,
							change: "compact",
							changed: true,
						},
					}
					expect(both).toEqual([answer, answer])
					expect(summaries).toBe(1)

					yield* fill(["seven", "eight", "nine", "ten", "eleven", "twelve"])
					expect(yield* compact("first")).toEqual(answer)
					expect(summaries).toBe(1)
					expect(yield* compact("first", {})).toMatchObject({
						status: 409,
						body: { error: { code: "idempotency_key_reused" } },
					})
					expect(yield* compact("second")).toEqual(answer)
					expect(summaries).toBe(2)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("says why the model wrote no summary, and compacts with the same key once it can", async () => {
		let failure: string | undefined = "400: max_tokens is too large"
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			const asked = extractLastUserText(context)
			const reply = makeAssistantReply(model, null, `Noted: ${asked.slice(0, 40)}`, 4, 2)
			return Promise.resolve(
				failure !== undefined && asked.includes("Additional focus:")
					? { ...reply, content: [], stopReason: "error" as const, errorMessage: failure }
					: reply,
			)
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const compact = post(
						apiFetch,
						`/v1/sessions/${session.id}/compact`,
						{ instructions: "Keep the color." },
						{ "idempotency-key": "why" },
					)
					for (const part of ["one", "two", "three", "four", "five", "six"]) {
						yield* ask(apiFetch, session.id, `Part ${part}: ${"filler words ".repeat(1200)}`)
					}
					expect(yield* compact).toMatchObject({
						status: 409,
						body: { error: { message: expect.stringContaining("max_tokens is too large") } },
					})
					failure = "529: Overloaded"
					expect(yield* compact).toMatchObject({
						status: 503,
						body: { error: { message: expect.stringContaining("Compact again.") } },
					})
					failure = undefined
					expect(yield* compact).toMatchObject({ status: 200, body: { changed: true } })
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("refuses both changes while a turn runs", async () => {
		const entered = Promise.withResolvers<void>()
		const resume = Promise.withResolvers<void>()
		const { layer, closeAll } = makePiDurableTestLayer(
			(model) => Promise.resolve(makeAssistantReply(model, null, "Done", 1, 1)),
			{
				beforePrepare: () =>
					Effect.promise(async () => {
						entered.resolve()
						await resume.promise
					}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${session.id}`
					yield* post(apiFetch, `${path}/runs`, { prompt: "Work for a while" })
					yield* Effect.promise(() => entered.promise)
					for (const [action, body] of [
						["compact", {}],
						["reset-context", { summary: "Start here." }],
					] as const) {
						const refused = yield* post(apiFetch, `${path}/${action}`, body)
						expect(refused.status).toBe(409)
						expect(JSON.stringify(refused.body)).toContain("is running a turn")
					}
					resume.resolve()
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			resume.resolve()
			await closeAll()
		}
	})

	it("refuses a compact when a turn starts after the first look, and takes the repeat with the same key", async () => {
		const entered = Promise.withResolvers<void>()
		const resume = Promise.withResolvers<void>()
		let looksIdle = false
		let summaries = 0
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context) => {
				const asked = extractLastUserText(context)
				if (asked.includes("Additional focus:")) {
					summaries += 1
				}
				if (asked.includes("Work for a while")) {
					entered.resolve()
					await resume.promise
				}
				return makeAssistantReply(model, null, `Noted: ${asked.slice(0, 40)}`, 4, 2)
			},
			{
				wrapSessionClient: (client) => ({
					...client,
					forSession: (sessionId) => {
						const session = client.forSession(sessionId)
						return {
							...session,
							getSnapshot: () =>
								Effect.map(session.getSnapshot(), (snapshot) =>
									snapshot === null || !looksIdle
										? snapshot
										: { ...snapshot, state: { ...snapshot.state, status: "idle" as const } },
								),
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const session = yield* createIdleSession(apiFetch)
					const path = `/v1/sessions/${session.id}`
					const compact = post(
						apiFetch,
						`${path}/compact`,
						{ instructions: "Keep the color." },
						{ "idempotency-key": "late" },
					)
					for (const part of ["one", "two", "three", "four", "five", "six"]) {
						yield* ask(apiFetch, session.id, `Part ${part}: ${"filler words ".repeat(1200)}`)
					}
					yield* post(apiFetch, `${path}/runs`, { prompt: "Work for a while" })
					yield* Effect.promise(() => entered.promise)
					looksIdle = true
					const refused = yield* compact
					looksIdle = false
					expect(refused.status).toBe(409)
					expect(JSON.stringify(refused.body)).toContain("is running a turn")
					expect(summaries).toBe(0)

					resume.resolve()
					expect(yield* ask(apiFetch, session.id, "And now?")).toMatchObject({
						status: "completed",
					})
					expect(yield* compact).toMatchObject({ status: 200, body: { changed: true } })
					expect(summaries).toBe(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			resume.resolve()
			await closeAll()
		}
	})
})
