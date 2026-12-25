import * as Digest from "effect/crypto/Digest"
import { takesCandidate } from "../src/Session/UnpinnedVersion.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	waitForSession,
	AUTH_HEADERS,
	makePiDurableTestLayer,
	makeAssistantReply,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Reply<A> {
	readonly status: number
	readonly body: A
}

it("assigns only unpinned sessions, compares their runs and guards experiment transitions", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				type Agent = {
					readonly id: string
					readonly version: number
					readonly name: string
					readonly system: string | null
					readonly updated_at: string
					readonly draft: {
						readonly base_version: number
						readonly changes: { readonly name?: string; readonly system?: string | null }
					} | null
				}
				type Session = { readonly id: string; readonly agent: { readonly version: number } }

				const agent = yield* call<Agent>("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
					system: "Be brief.",
				})
				expect(agent.status).toBe(201)
				expect(agent.body.draft).toBeNull()
				const path = `/v1/agents/${agent.body.id}`
				const env = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
					name: "Env",
				})

				const url = path + "/experiment"
				type Arm = {
					version: number
					runs: number
					completed: number
					goals: ReadonlyArray<{ rate: number }>
				}
				type Experiment = {
					id: string
					state: string
					confirmation: string
					baseline: Arm
					candidate: Arm
				}
				const read = () => Effect.map(call<Experiment>("GET", url), (result) => result.body)
				const change = (type: string, confirmation: string) =>
					call("POST", url, { type, confirmation })
				const plan = () => call("POST", url, { type: "plan", share: 10 })
				const draft = (name: string) => call("POST", path, { target: "draft", name })
				const open = (actor?: string, version?: number) =>
					call<Session>("POST", "/v1/sessions", {
						agent:
							version === undefined ? agent.body.id : { type: "agent", id: agent.body.id, version },
						environment_id: env.body.id,
						...(actor === undefined
							? {}
							: {
									initial_events: [
										{ type: "user.message", actor, content: [{ type: "text", text: "hello" }] },
									],
								}),
					})
				expect((yield* plan()).status).toBe(409)
				yield* draft("First")
				expect((yield* plan()).status).toBe(200)
				const stale = yield* read()
				yield* draft("Second")
				expect((yield* change("apply", stale.confirmation)).status).toBe(409)
				expect((yield* change("discard", stale.confirmation)).status).toBe(200)
				expect((yield* plan()).status).toBe(200)
				const planned = yield* read()
				expect(planned.state).toBe("draft")
				expect((yield* open()).body.agent.version).toBe(1)
				expect((yield* change("apply", planned.confirmation)).status).toBe(200)
				expect((yield* change("promote", planned.confirmation)).status).toBe(409)
				expect((yield* call("POST", path, { name: "Unrelated change" })).status).toBe(409)
				expect(
					(yield* call("POST", path + "/rollback", { version: 2, to_version: 1 })).status,
				).toBe(409)
				const running = yield* read()
				expect(running.state).toBe("running")
				const automation = yield* call<{ readonly agent: { readonly version: number } }>(
					"POST",
					"/v1/automations",
					{
						name: "Daily note",
						agent: agent.body.id,
						environment_id: env.body.id,
						initial_events: [
							{ type: "user.message", content: [{ type: "text", text: "Write the note." }] },
						],
					},
				)
				expect(automation.status, JSON.stringify(automation.body)).toBe(201)
				expect(automation.body.agent.version).toBe(1)
				const parent = yield* call<{
					readonly subagents: { readonly agents: ReadonlyArray<unknown> }
				}>("POST", "/v1/agents", {
					name: "Lead",
					model: "gpt-4o-mini",
					subagents: { max_concurrent: 1, agents: [{ agent_id: agent.body.id }] },
				})
				expect(parent.status, JSON.stringify(parent.body)).toBe(201)
				expect(parent.body.subagents.agents).toEqual([{ agent_id: agent.body.id, version: 1 }])
				const goal = yield* call<{ id: string }>("POST", "/v1/goals", {
					agent_id: agent.body.id,
					name: "Asked",
					matcher: { type: "event", event_type: "user.message" },
				})
				const digest = yield* Digest.Digest
				let actor = ""
				for (let i = 0; i < 1000; i++) {
					const name = "customer-" + i
					if (
						yield* takesCandidate(
							digest,
							{ id: running.id, share: 10 },
							{ actor: name, id: "unused" },
						)
					) {
						actor = name
						break
					}
				}
				expect(actor).not.toBe("")
				const first = yield* open(actor)
				expect(first.body.agent.version).toBe(2)
				const second = yield* open(actor)
				expect(second.body.agent.version).toBe(first.body.agent.version)
				const pinned = yield* open(actor, 1)
				expect(pinned.body.agent.version).toBe(1)
				const sessions = yield* SessionClient
				for (const response of [first, second, pinned]) {
					const id = response.body.id
					yield* waitForSession(fetch, id, (s) => s.status === "idle" && s.turn === 1)
					yield* sessions.forSession(id).flushTenantOutbox()
				}
				const results = yield* read()
				const arm = first.body.agent.version === 1 ? results.baseline : results.candidate
				expect(arm).toMatchObject({
					runs: 2,
					completed: 2,
					goals: [{ goal_id: goal.body.id, runs: 2, hits: 2, rate: 1 }],
				})
				expect(results.baseline.runs + results.candidate.runs).toBe(2)
				expect((yield* change("promote", running.confirmation)).status).toBe(200)
				expect((yield* open()).body.agent.version).toBe(2)
				const promoted = yield* read()
				expect(promoted.state).toBe("promoted")
				expect((yield* change("undo", promoted.confirmation)).status).toBe(200)
				expect((yield* call<Agent>("GET", path)).body).toMatchObject({ version: 3, name: "Writer" })
				expect((yield* open()).body.agent.version).toBe(3)
				expect((yield* read()).state).toBe("discarded")
				yield* draft("Third")
				expect((yield* plan()).status).toBe(200)
				expect((yield* change("apply", (yield* read()).confirmation)).status).toBe(200)
				expect((yield* change("discard", (yield* read()).confirmation)).status).toBe(200)
				expect((yield* call<Agent>("GET", path)).body).toMatchObject({ version: 5, name: "Writer" })
				expect(
					(yield* call<Experiment>("GET", url + "?experiment_id=" + running.id)).body.candidate
						.runs,
				).toBe(2)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("answers each change with the experiment and the token the next change takes", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				interface Changed {
					readonly id: string
					readonly experiment: { readonly state: string; readonly confirmation: string }
				}
				const agent = yield* call<{ readonly id: string }>("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
				})
				const path = `/v1/agents/${agent.body.id}`
				const url = `${path}/experiment`
				const send = (body: unknown) => call<Changed>("POST", url, body)
				const change = (type: string, last: Reply<Changed>) =>
					send({ type, confirmation: last.body.experiment.confirmation })
				const shows = (changed: Reply<Changed>, state: string) =>
					Effect.map(call<{ readonly id: string }>("GET", url), (read) => {
						expect(changed.status).toBe(200)
						expect(changed.body).toEqual({ id: read.body.id, experiment: read.body })
						expect(changed.body.experiment.state).toBe(state)
					})
				yield* call("POST", path, { target: "draft", name: "Candidate" })
				const planned = yield* send({ type: "plan", share: 10 })
				yield* shows(planned, "draft")
				const running = yield* change("apply", planned)
				yield* shows(running, "running")
				expect((yield* change("discard", planned)).status).toBe(409)
				const promoted = yield* change("promote", running)
				yield* shows(promoted, "promoted")
				expect((yield* change("undo", running)).status).toBe(409)
				const undone = yield* change("undo", promoted)
				yield* shows(undone, "discarded")
				expect((yield* change("undo", promoted)).status).toBe(409)

				yield* call("POST", path, { target: "draft", name: "Dropped plan" })
				yield* shows(
					yield* change("discard", yield* send({ type: "plan", share: 10 })),
					"discarded",
				)
				const replanned = yield* send({ type: "plan", share: 10 })
				yield* shows(yield* change("discard", yield* change("apply", replanned)), "discarded")
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("answers a saved change with its id alone when it cannot show the experiment that change left", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const real = yield* TenantClient
				let failNextRead = false
				let afterFinish: Effect.Effect<unknown> = Effect.void
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(TenantClient, {
						...real,
						forTenant: (workspace) => {
							const tenant = real.forTenant(workspace)
							return {
								...tenant,
								groupRunIndex: (filter, groupBy) =>
									Effect.suspend(() => {
										if (failNextRead) {
											failNextRead = false
											return Effect.die(new Error("run index unavailable"))
										}
										return tenant.groupRunIndex(filter, groupBy)
									}),
								finishExperiment: (...input) =>
									Effect.tap(tenant.finishExperiment(...input), () => {
										const next = afterFinish
										afterFinish = Effect.void
										return next
									}),
							}
						},
					}),
				)
				const call = <A>(
					method: string,
					path: string,
					body?: unknown,
					headers: Readonly<Record<string, string>> = AUTH_HEADERS,
				) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: { ...headers },
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				interface Experiment {
					readonly id: string
					readonly state: string
					readonly confirmation: string
				}
				const agent = yield* call<{ readonly id: string }>("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
				})
				const path = `/v1/agents/${agent.body.id}`
				const url = `${path}/experiment`
				const read = Effect.map(call<Experiment>("GET", url), ({ body }) => body)
				const change = (type: string, headers?: Readonly<Record<string, string>>) =>
					Effect.flatMap(read, ({ confirmation }) =>
						call("POST", url, { type, confirmation }, headers),
					)
				yield* call("POST", path, { target: "draft", name: "Candidate" })
				yield* call("POST", url, { type: "plan", share: 10 })
				const { id, confirmation } = yield* read

				failNextRead = true
				const applied = yield* call("POST", url, { type: "apply", confirmation })
				expect(failNextRead).toBe(false)
				expect(applied).toEqual({ status: 200, body: { id } })
				expect((yield* read).state).toBe("running")

				let undone: Reply<unknown> | undefined
				afterFinish = Effect.map(change("undo"), (reply) => {
					undone = reply
				})
				expect(yield* change("promote")).toEqual({ status: 200, body: { id } })
				expect(undone).toMatchObject({ status: 200, body: { experiment: { state: "discarded" } } })
				expect((yield* read).state).toBe("discarded")

				const keyWith = (scopes: ReadonlyArray<string>) =>
					Effect.map(
						call<{ readonly secret: string }>("POST", "/v1/api_keys", { name: "Planner", scopes }),
						({ status, body }) => {
							expect(status).toBe(201)
							return { authorization: `Bearer ${body.secret}` }
						},
					)
				const writes = yield* keyWith(["agents:write"])
				const readsToo = yield* keyWith(["agents:read", "agents:write"])
				yield* call("POST", path, { target: "draft", name: "Another candidate" })
				const planned = yield* call("POST", url, { type: "plan", share: 10 }, writes)
				expect((yield* call("GET", url, undefined, writes)).status).toBe(403)
				const second = yield* read
				expect(second.state).toBe("draft")
				expect(planned).toEqual({ status: 200, body: { id: second.id } })
				expect(yield* change("apply", readsToo)).toMatchObject({
					status: 200,
					body: { id: second.id, experiment: { state: "running" } },
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("counts a session whose create was cut short and repeated with its key", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const real = yield* TenantClient
				let cut = true
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(TenantClient, {
						...real,
						forTenant: (workspace) => {
							const tenant = real.forTenant(workspace)
							return {
								...tenant,
								recordExperimentSession: (...input) =>
									Effect.suspend(() => {
										if (cut) {
											cut = false
											return Effect.die(new Error("the workspace went away"))
										}
										return tenant.recordExperimentSession(...input)
									}),
							}
						},
					}),
				)
				const call = <A>(
					method: string,
					path: string,
					body?: unknown,
					headers: Readonly<Record<string, string>> = {},
				) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: { ...AUTH_HEADERS, ...headers },
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				interface Experiment {
					readonly state: string
					readonly confirmation: string
					readonly baseline: { readonly runs: number }
					readonly candidate: { readonly runs: number }
				}
				const agent = yield* call<{ readonly id: string }>("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
				})
				const path = `/v1/agents/${agent.body.id}`
				const url = `${path}/experiment`
				const read = Effect.map(call<Experiment>("GET", url), ({ body }) => body)
				yield* call("POST", path, { target: "draft", name: "Candidate" })
				yield* call("POST", url, { type: "plan", share: 10 })
				const { confirmation } = yield* read
				yield* call("POST", url, { type: "apply", confirmation })
				const environment = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
					name: "Env",
				})

				const create = call<{ readonly id: string }>(
					"POST",
					"/v1/sessions",
					{
						agent: agent.body.id,
						environment_id: environment.body.id,
						initial_events: [{ type: "user.message", content: [{ type: "text", text: "hello" }] }],
					},
					{ "idempotency-key": "cut-create" },
				)
				expect((yield* create).status).toBe(500)
				const repeated = yield* create
				expect(repeated.status).toBe(201)
				yield* waitForSession(
					fetch,
					repeated.body.id,
					(session) => session.status === "idle" && session.turn === 1,
				)
				yield* (yield* SessionClient).forSession(repeated.body.id).flushTenantOutbox()
				const { baseline, candidate } = yield* read
				expect(baseline.runs + candidate.runs).toBe(1)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("counts a session for the version it opened with when two people create it with one key at once", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const real = yield* TenantClient
				let meanwhile: Effect.Effect<unknown> = Effect.void
				const { fetch } = yield* makeApiHandler.pipe(
					Effect.provideService(TenantClient, {
						...real,
						forTenant: (workspace) => {
							const tenant = real.forTenant(workspace)
							return {
								...tenant,
								recordExperimentSession: (...input) =>
									Effect.suspend(() => {
										const other = meanwhile
										meanwhile = Effect.void
										return Effect.andThen(other, tenant.recordExperimentSession(...input))
									}),
							}
						},
					}),
				)
				const call = <A>(
					method: string,
					path: string,
					body?: unknown,
					headers: Readonly<Record<string, string>> = {},
				) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: { ...AUTH_HEADERS, ...headers },
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				interface Experiment {
					readonly id: string
					readonly state: string
					readonly confirmation: string
					readonly baseline: { readonly runs: number }
					readonly candidate: { readonly runs: number }
				}
				const agent = yield* call<{ readonly id: string }>("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
				})
				const path = `/v1/agents/${agent.body.id}`
				const url = `${path}/experiment`
				const read = Effect.map(call<Experiment>("GET", url), ({ body }) => body)
				yield* call("POST", path, { target: "draft", name: "Candidate" })
				yield* call("POST", url, { type: "plan", share: 10 })
				const { id: experiment, confirmation } = yield* read
				yield* call("POST", url, { type: "apply", confirmation })
				const environment = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
					name: "Env",
				})

				const digest = yield* Digest.Digest
				const actorWhere = (candidate: boolean) =>
					Effect.gen(function* () {
						for (let i = 0; i < 1000; i++) {
							const actor = `customer-${i}`
							const split = { id: experiment, share: 10 }
							if ((yield* takesCandidate(digest, split, { actor, id: "unused" })) === candidate) {
								return actor
							}
						}
						return yield* Effect.die(new Error("No such actor."))
					})
				interface Created {
					readonly id: string
					readonly agent: { readonly version: number }
				}
				const create = (actor: string) =>
					call<Created>("POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: environment.body.id,
						key: "shared-desk",
						initial_events: [
							{ type: "user.message", actor, content: [{ type: "text", text: "hello" }] },
						],
					})
				// The first person's create has decided on the current version when the second one's opens the session.
				let opened: Reply<Created> | undefined
				meanwhile = Effect.map(create(yield* actorWhere(true)), (reply) => {
					opened = reply
				})
				const late = yield* create(yield* actorWhere(false))
				expect([opened?.status, late.status]).toEqual([201, 201])
				expect(late.body.id).toBe(opened?.body.id)
				expect(late.body.agent.version).toBe(2)
				const session = yield* call<{ readonly agent: { readonly version: number } }>(
					"GET",
					`/v1/sessions/${late.body.id}`,
				)
				expect(session.body.agent.version).toBe(2)
				yield* waitForSession(
					fetch,
					late.body.id,
					(session) => session.status === "idle" && session.turn >= 1,
				)
				yield* (yield* SessionClient).forSession(late.body.id).flushTenantOutbox()
				const { baseline, candidate } = yield* read
				expect(baseline.runs).toBe(0)
				expect(candidate.runs).toBeGreaterThan(0)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})

it("routes a tenth of actors and anonymous sessions independently", async () => {
	const split = { id: "exp_example", share: 10 }
	const counts = await Effect.runPromise(
		Effect.gen(function* () {
			const digest = yield* Digest.Digest
			let named = 0
			let anonymous = 0
			for (let i = 0; i < 2000; i++) {
				const id = String(i)
				if (yield* takesCandidate(digest, split, { id, actor: id })) {
					named++
				}
				if (yield* takesCandidate(digest, split, { id, actor: undefined })) {
					anonymous++
				}
			}
			return [named, anonymous]
		}).pipe(Effect.provide(Digest.layerWebCrypto)),
	)
	for (const count of counts) {
		expect(count).toBeGreaterThan(160)
		expect(count).toBeLessThan(240)
	}
})
