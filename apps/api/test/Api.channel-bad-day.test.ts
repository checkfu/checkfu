import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { afterEach, expect, it, vi } from "vitest"
import { channelIn, idIn, inWorld, message, openWorkspace } from "./helpers/ChannelWorld.ts"
import type { World } from "./helpers/ChannelWorld.ts"

const Conversations = Schema.Struct({
	data: Schema.Array(Schema.Struct({ session_id: Schema.String })),
})
const Events = Schema.Struct({
	data: Schema.Array(
		Schema.Struct({
			type: Schema.optionalKey(Schema.String),
			outcome: Schema.optionalKey(Schema.String),
			reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
			session_id: Schema.optionalKey(Schema.String),
		}),
	),
})

const secret = "signing-secret-of-the-bad-day"

const openChannel = (world: World, more: { readonly senders?: object } = {}) =>
	Effect.gen(function* () {
		const { workspace, make, target, vault } = yield* openWorkspace(world, "Bad day")
		const channel = channelIn(
			yield* make("/v1/inbound_channels", { ...target, ...more, signing_secret: secret }),
		)
		const path = `/v1/inbound_channels/${channel.id}`
		const call = (method: string, at: string, payload?: unknown, within?: string) =>
			Effect.map(world.call(method, at, payload, within), ({ status, body }) => {
				expect(status, JSON.stringify(body)).toBe(200)
				return body
			})
		const read = <A, I>(at: string, schema: Schema.Codec<A, I>) =>
			Effect.map(call("GET", at, undefined, workspace), (body) =>
				Schema.decodeUnknownSync(schema)(body),
			)
		const now = Date.now
		let passed = 0
		vi.spyOn(Date, "now").mockImplementation(() => now() + passed)
		return {
			link: (sender: string) =>
				Effect.map(make(`${path}/identities`, { sender, vault_ids: [vault] }), idIn),
			unlink: (identity: string) =>
				Effect.map(
					world.call("DELETE", `${path}/identities/${identity}`, undefined, workspace),
					({ status, body }) => {
						expect(status, JSON.stringify(body)).toBeLessThan(300)
					},
				),
			limitSpend: (default_model_spend_limit_micro_usd: number) =>
				call(
					"POST",
					`/v1/agents/${target.agent_id}`,
					{ version: 1, default_model_spend_limit_micro_usd },
					workspace,
				),
			archiveAgent: call("POST", `/v1/agents/${target.agent_id}/archive`, undefined, workspace),
			update: (payload: unknown) => call("POST", path, payload, workspace),
			admission: (new_work: "paused" | "allowed") =>
				call("POST", `/v1/workspaces/${workspace}`, { admission: { new_work } }),
			say: (id: string, user = "UONE", text = `Message ${id}`) =>
				Effect.map(
					world.deliver(channel.path, secret, message(`1760000001.00000${id}`, user, text)),
					(status) => {
						expect(status).toBe(200)
					},
				),
			/** A message in the thread that message `1` of the same person started. */
			reply: (id: string, user = "UONE") =>
				Effect.map(
					world.deliver(
						channel.path,
						secret,
						message(`1760000001.00000${id}`, user, `Message ${id}`, "1760000001.000001"),
					),
					(status) => {
						expect(status).toBe(200)
					},
				),
			/** The sessions that failed events of the log name. */
			failedSessions: Effect.map(read(`${path}/events`, Events), ({ data }) =>
				data.flatMap(({ outcome, session_id }) =>
					outcome === "failed" && session_id !== undefined ? [session_id] : [],
				),
			),
			sessions: Effect.map(read(`${path}/conversations`, Conversations), ({ data }) =>
				data.map(({ session_id }) => session_id),
			),
			passed: () => passed,
			/** Lets the channel work while `minutes` of its clock go by. */
			pass: (minutes: number) =>
				world.host.fire.pipe(
					Effect.tap(() =>
						Effect.sync(() => {
							passed += 2000
						}),
					),
					Effect.repeat({ times: minutes * 30, schedule: Schedule.spaced("30 millis") }),
				),
			log: Effect.map(read(`${path}/events`, Events), ({ data }) =>
				data.map(({ type, outcome, reason }) =>
					[outcome ?? type, reason].filter(Boolean).join(" "),
				),
			),
			/** How many messages the agent got, in every conversation. */
			turns: Effect.gen(function* () {
				const { data } = yield* read(`${path}/conversations`, Conversations)
				const events = yield* Effect.forEach(data, ({ session_id }) =>
					read(`/v1/sessions/${session_id}/events`, Events),
				)
				return events.flatMap((page) => page.data.filter(({ type }) => type === "user.message"))
					.length
			}),
		}
	})

afterEach(() => vi.restoreAllMocks())

it.each([
	{ status: "throttled" },
	{ status: "throttled", retryAfterMs: 1000 },
	{ status: "unavailable" },
] as const)(
	"sends a reply once after the platform answers %o for five minutes, and runs a repeated delivery once",
	{ timeout: 90_000 },
	(failure) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, pass, passed, log, turns } = yield* openChannel(world)
				world.platform.answers = () => (passed() < 5 * 60_000 ? failure : undefined)
				yield* say("1")
				yield* say("1")
				yield* pass(4)
				yield* say("1")
				yield* pass(6)
				expect({
					log: (yield* log).toSorted(),
					replies: world.replies.length,
					turns: yield* turns,
				}).toEqual({
					log: ["deduplicated", "deduplicated", "received", "replied"],
					replies: 1,
					turns: 1,
				})
			}),
		),
)

it(
	"answers a conversation in order after an outage of twelve minutes, and the others during it",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, pass, passed, log, turns } = yield* openChannel(world)
				let answer = 0
				world.platform.says = () => `Answer ${++answer}`
				world.platform.answers = (text) =>
					text === "Answer 1" && passed() < 12 * 60_000 ? { status: "throttled" } : undefined
				yield* say("1")
				yield* pass(1)
				yield* reply("2")
				yield* pass(1)
				yield* reply("3")
				yield* pass(1)
				yield* say("4", "UTWO")
				yield* pass(1)
				expect(world.replies).toEqual(["Answer 4"])
				yield* pass(11)
				expect(world.replies).toEqual(["Answer 4", "Answer 1", "Answer 2", "Answer 3"])
				expect(yield* turns).toBe(4)
				expect((yield* log).filter((entry) => entry !== "received")).toEqual(
					Array.from({ length: 4 }, () => "replied"),
				)
			}),
		),
)

it.each(["listed", "linked"] as const)(
	"starts nothing for a person whom a channel of %s senders stops admitting while the message waits",
	{ timeout: 90_000 },
	(type) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, update, link, unlink, pass, log, turns } = yield* openChannel(world, {
					senders: type === "linked" ? { type } : { type, ids: ["UONE", "UTWO"] },
				})
				const identity = type === "linked" ? yield* link("UONE") : undefined
				if (type === "linked") {
					yield* link("UTWO")
				}
				yield* say("1", "UONE")
				yield* say("2", "UTWO")
				yield* identity === undefined
					? update({ senders: { type: "listed", ids: ["UTWO"] } })
					: unlink(identity)
				yield* pass(1)
				expect({
					log: (yield* log).toSorted(),
					replies: world.replies.length,
					turns: yield* turns,
				}).toEqual({
					log: ["ignored sender_not_admitted", "received", "received", "replied"],
					replies: 1,
					turns: 1,
				})
			}),
		),
)

it(
	"answers a removed person whose message had already started a turn, though the channel lost the receipt",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, update, pass, log, turns } = yield* openChannel(world, {
					senders: { type: "listed", ids: ["UONE", "UTWO"] },
				})
				let lost = 0
				world.platform.taken = Effect.suspend(() => {
					lost += 1
					return Effect.die(new Error("The receipt was lost."))
				})
				yield* say("1", "UONE")
				yield* world.host.fire.pipe(
					Effect.repeat({
						times: 100,
						schedule: Schedule.spaced("30 millis"),
						until: () => lost === 1,
					}),
				)
				yield* update({ senders: { type: "listed", ids: ["UTWO"] } })
				yield* pass(1)
				expect({
					lost,
					log: (yield* log).toSorted(),
					replies: world.replies.length,
					turns: yield* turns,
				}).toEqual({ lost: 1, log: ["received", "replied"], replies: 1, turns: 1 })
			}),
		),
)

it(
	"keeps a message while its credential cannot be checked, and answers again once an ended one is back",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, pass, log } = yield* openChannel(world)
				world.platform.access = "unavailable"
				yield* say("1")
				yield* pass(3)
				expect(world.replies).toHaveLength(0)
				world.platform.access = "active"
				yield* pass(1)
				expect(world.replies).toHaveLength(1)
				world.platform.access = "ended"
				yield* say("2")
				yield* pass(1)
				world.platform.access = "active"
				yield* say("3")
				yield* pass(1)
				expect(world.replies).toHaveLength(2)
				expect((yield* log).toSorted()).toEqual([
					"failed credential_unavailable",
					"received",
					"received",
					"received",
					"replied",
					"replied",
				])
			}),
		),
)

it("answers the next message once a paused workspace takes work again", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { say, pass, admission, log } = yield* openChannel(world)
			yield* say("1")
			yield* pass(1)
			yield* admission("paused")
			yield* say("2")
			yield* pass(1)
			yield* admission("allowed")
			yield* say("3")
			yield* pass(1)
			expect(world.replies).toHaveLength(2)
			expect((yield* log).toSorted()).toEqual([
				"failed workspace_paused",
				"received",
				"received",
				"received",
				"replied",
				"replied",
			])
		}),
	),
)

it(
	"logs a turn that failed as failed, and tells the person nothing of the cause",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, pass, log, failedSessions, sessions } = yield* openChannel(world)
				world.platform.modelDown = true
				yield* say("1")
				yield* pass(1)
				expect(world.replies).toEqual([
					"I stopped before I could finish that request. You can ask again.",
				])
				expect((yield* log).toSorted()).toEqual(["failed turn_failed", "received"])
				expect(yield* failedSessions).toEqual(yield* sessions)
			}),
		),
)

it(
	"logs a turn that its limit of tool calls ended as failed, though it has a text",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, pass, log, failedSessions, sessions } = yield* openChannel(world)
				world.platform.toolLimit = true
				yield* say("1")
				yield* pass(1)
				expect(world.replies).toEqual([
					expect.stringMatching(/^I stopped: this turn reached its limit/u),
				])
				expect((yield* log).toSorted()).toEqual(["failed turn_failed", "received"])
				expect(yield* failedSessions).toEqual(yield* sessions)
			}),
		),
)

it(
	"logs a whole answer as replied when its price is what reaches the spend limit",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, limitSpend, pass, log } = yield* openChannel(world)
				yield* limitSpend(1)
				world.platform.tokens = 10_000
				yield* say("1")
				yield* pass(1)
				expect(world.replies).toEqual(["ok"])
				expect((yield* log).toSorted()).toEqual(["received", "replied"])
			}),
		),
)

it("names an archived agent as the reason a message is dropped", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { say, archiveAgent, pass, log } = yield* openChannel(world)
			yield* archiveAgent
			yield* say("1")
			yield* pass(1)
			expect(world.replies).toEqual([])
			expect((yield* log).toSorted()).toEqual(["failed agent_archived", "received"])
		}),
	),
)
