import { SessionId } from "@checkfu/domain/Session"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { afterEach, expect, it, vi } from "vitest"
import type { ChannelSendFailure } from "../src/Incoming/InboundChannelVault.ts"
import { channelIn, idIn, inWorld, message, openWorkspace, press } from "./helpers/ChannelWorld.ts"
import type { World } from "./helpers/ChannelWorld.ts"

const Conversations = Schema.Struct({
	data: Schema.Array(Schema.Struct({ session_id: Schema.String })),
})
const Events = Schema.Struct({
	data: Schema.Array(
		Schema.Struct({
			id: Schema.String,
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
			limitAnswers: (requires_action_timeout_seconds: number) =>
				call(
					"POST",
					`/v1/agents/${target.agent_id}`,
					{ version: 1, requires_action_timeout_seconds },
					workspace,
				),
			revoke: call("DELETE", path, undefined, workspace),
			eraseWorkspace: world.call("DELETE", `/v1/workspaces/${workspace}`),
			storeModel: (model: string) => world.storeModel(workspace, target.agent_id, model),
			archiveAgent: call("POST", `/v1/agents/${target.agent_id}/archive`, undefined, workspace),
			/** Everything the channel stores, as text. */
			held: world.host.held(channel.id),
			/** Starts to erase the workspace, and stops before this channel is erased with it. */
			beginErasing: world.host
				.release(channel.id, (methods) => ({ ...methods, erase: () => Effect.die("stopped") }))
				.pipe(Effect.andThen(world.call("DELETE", `/v1/workspaces/${workspace}`))),
			/** Leaves the replies so far as v0.0.9 did when it stopped during a send: nothing runs them again. */
			cutOffReplies: world.host.leaveReplies(channel.id, { state: "sending", part: 0 }),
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
			/** A message in a thread, the one that message `1` of the same person started unless another is named. */
			reply: (id: string, user = "UONE", thread = "1760000001.000001") =>
				Effect.map(
					world.deliver(
						channel.path,
						secret,
						message(`1760000001.00000${id}`, user, `Message ${id}`, thread),
					),
					(status) => {
						expect(status).toBe(200)
					},
				),
			/** `user` presses Approve under the approval request that was sent `nth`. */
			approve: (nth: number, user = "UONE", again = 0) =>
				Effect.map(
					world.deliver(
						channel.path,
						secret,
						press(
							user,
							world.platform.buttons[nth]?.[0] ?? "",
							`176000000${9 - again}.0000${10 + nth}`,
						),
					),
					(status) => {
						expect(status).toBe(200)
					},
				),
			/** Someone with access to the workspace approves the first call that waits. */
			approveBySession: Effect.gen(function* () {
				const { data } = yield* read(`${path}/conversations`, Conversations)
				const session = data[0]?.session_id ?? ""
				const events = yield* read(`/v1/sessions/${session}/events`, Events)
				yield* Effect.forEach(
					events.data.filter(({ type }) => type === "agent.mcp_tool_use").slice(0, 1),
					({ id }) =>
						call(
							"POST",
							`/v1/sessions/${session}/events`,
							{
								events: [{ type: "user.tool_confirmation", tool_use_id: id, result: "allow" }],
							},
							workspace,
						),
				)
			}),
			/** The sessions that failed events of the log name. */
			failedSessions: Effect.map(read(`${path}/events`, Events), ({ data }) =>
				data.flatMap(({ outcome, session_id }) =>
					outcome === "failed" && session_id !== undefined ? [session_id] : [],
				),
			),
			sessions: Effect.map(read(`${path}/conversations`, Conversations), ({ data }) =>
				data.map(({ session_id }) => session_id),
			),
			/** Sends a message to the first conversation's session from outside the channel. */
			write: (text: string) =>
				Effect.flatMap(read(`${path}/conversations`, Conversations), ({ data }) =>
					call(
						"POST",
						`/v1/sessions/${data[0]?.session_id}/events`,
						{ events: [{ type: "user.message", content: [{ type: "text", text }] }] },
						workspace,
					),
				),
			/** Takes back, or steers to the running turn, the oldest message that waits in the first conversation. */
			unqueue: (how: "taken back" | "steered") =>
				Effect.gen(function* () {
					const { data } = yield* read(`${path}/conversations`, Conversations)
					const inputs = `/v1/sessions/${data[0]?.session_id}/inputs`
					const waiting = yield* read(inputs, Events)
					expect(waiting.data).not.toHaveLength(0)
					const input = `${inputs}/${waiting.data[0]?.id}`
					yield* how === "steered"
						? call("POST", `${input}/steer`, undefined, workspace)
						: call("DELETE", input, undefined, workspace)
				}),
			/** Leaves the messages that wait as v0.0.9 stored them. */
			agedMessages: world.host.leaveMessages(channel.id),
			/** Lets the channel work until something is so. */
			workUntil: (so: () => boolean) =>
				world.host.fire.pipe(
					Effect.tap(() =>
						Effect.sync(() => {
							passed += 500
						}),
					),
					Effect.repeat({ times: 300, schedule: Schedule.spaced("10 millis"), until: so }),
					Effect.tap(() => Effect.sync(() => expect(so()).toBe(true))),
				),
			/** Gives the channel another agent. */
			replaceAgent: Effect.gen(function* () {
				const agent = yield* make("/v1/agents", { name: "The next one", model: "gpt-4o-mini" })
				yield* call("POST", path, { agent_id: idIn(agent) }, workspace)
			}),
			/** Opens a session outside the channel. */
			openSession: Effect.map(
				make("/v1/sessions", {
					agent: target.agent_id,
					environment_id: target.environment_id,
				}),
				idIn,
			),
			/** Sends a message to the first conversation whose thread a session takes. */
			giveThread: (session: string, text: string) =>
				Effect.gen(function* () {
					const { data } = yield* read(`${path}/conversations`, Events)
					const sent = yield* world.channels.send(
						channel.id,
						workspace,
						data[0]?.id ?? "",
						text,
						null,
						SessionId.make(session),
					)
					expect(sent).toMatchObject({ status: "sent", takesReplies: true })
					return `17600000${world.replies.length}.000001`
				}),
			/** Waits until a session's turn is over. */
			settled: (session: string, status = "idle") =>
				world.call("GET", `/v1/sessions/${session}`, undefined, workspace).pipe(
					Effect.repeat({
						times: 300,
						schedule: Schedule.spaced("10 millis"),
						until: ({ body }) =>
							Schema.decodeUnknownSync(Schema.Struct({ status: Schema.String }))(body).status ===
							status,
					}),
					Effect.tap(({ body }) => Effect.sync(() => expect(body).toMatchObject({ status }))),
				),
			/** How many sessions the workspace has, archived ones too. */
			opened: Effect.map(
				read("/v1/sessions?include_archived=true", Events),
				({ data }) => data.length,
			),
			archiveSession: Effect.flatMap(read(`${path}/conversations`, Conversations), ({ data }) =>
				call("POST", `/v1/sessions/${data[0]?.session_id}/archive`, undefined, workspace),
			),
			deleteSession: Effect.flatMap(read(`${path}/conversations`, Conversations), ({ data }) =>
				call("DELETE", `/v1/sessions/${data[0]?.session_id}`, undefined, workspace),
			),
			/** Lets time go by while the channel does nothing. */
			skip: (hours: number) =>
				Effect.sync(() => {
					passed += hours * 60 * 60_000
				}),
			/** Sets the clock to a moment. */
			setClock: (iso: string) =>
				Effect.map(Clock.currentTimeMillis, (at) => {
					passed += Date.parse(iso) - at
				}),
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

it(
	"sends every part of a long answer before the next answer, also while a part in the middle is put off",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, pass, passed, held } = yield* openChannel(world)
				const paragraphs = ["a", "b", "c"].map((letter) => letter.repeat(3000))
				let answer = 0
				world.platform.says = () => (++answer === 1 ? paragraphs.join("\n\n") : "Answer 2")
				world.platform.answers = (text) =>
					text.startsWith("b") && passed() < 5 * 60_000 ? { status: "throttled" } : undefined
				yield* say("1")
				yield* pass(1)
				yield* reply("2")
				yield* pass(1)
				expect(answer).toBe(2)
				expect(world.replies.map((text) => text.trim())).toEqual(paragraphs.slice(0, 1))
				yield* pass(9)
				expect(world.replies.map((text) => text.trim())).toEqual([...paragraphs, "Answer 2"])
				expect((yield* held).match(/"state":"\w+"/gu)).toEqual(['"state":"done"', '"state":"done"'])
			}),
		),
)

it(
	"answers at once after a reply that an earlier release left cut off, and never sends that one again",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, pass, cutOffReplies } = yield* openChannel(world)
				let answer = 0
				world.platform.says = () => `Answer ${++answer}`
				yield* say("1")
				yield* pass(1)
				yield* cutOffReplies
				yield* reply("2")
				yield* pass(1)
				expect(world.replies).toEqual(["Answer 1", "Answer 2"])
			}),
		),
)

it.each(["archived", "deleted"] as const)(
	"opens a new session for the next messages of a chat whose session was %s, each time it is",
	{ timeout: 90_000 },
	(ended) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const channel = yield* openChannel(world)
				const { say, reply, pass, log, sessions } = channel
				const end = ended === "archived" ? channel.archiveSession : channel.deleteSession
				let answer = 0
				world.platform.says = () => `Answer ${++answer}`
				yield* say("1")
				yield* pass(1)
				const [first] = yield* sessions
				yield* end
				yield* reply("2")
				yield* reply("3")
				yield* pass(1)
				const [second] = yield* sessions
				expect(world.replies).toEqual(["Answer 1", "Answer 2", "Answer 3"])
				expect(second).not.toBe(first)
				yield* reply("4")
				yield* pass(1)
				expect(yield* sessions).toEqual([second])
				yield* end
				yield* reply("5")
				yield* pass(1)
				expect(world.replies).toEqual(Array.from({ length: 5 }, (_, n) => `Answer ${n + 1}`))
				const last = yield* sessions
				expect(last).toHaveLength(1)
				expect([first, second]).not.toContain(last[0])
				expect((yield* log).filter((entry) => entry.startsWith("failed"))).toEqual([])
			}),
		),
)

it.each([
	{ ended: "archived", replies: ["Answer 1", "Answer 2", "Answer 3"], failed: [] },
	{
		ended: "deleted",
		replies: ["Answer 1", "Answer 3"],
		failed: ["failed session_unavailable"],
	},
] as const)(
	"runs a message once when its receipt was lost and its session was then $ended",
	{ timeout: 90_000 },
	({ ended, replies, failed }) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const channel = yield* openChannel(world)
				const { say, reply, pass, log, sessions, failedSessions, settled, workUntil } = channel
				let answer = 0
				world.platform.says = () => `Answer ${++answer}`
				yield* say("1")
				yield* pass(1)
				const [first = "none"] = yield* sessions
				let lost = 0
				world.platform.taken = Effect.suspend(() => {
					lost += 1
					world.platform.taken = Effect.void
					return Effect.die(new Error("The receipt was lost."))
				})
				yield* reply("2")
				yield* workUntil(() => lost === 1)
				yield* settled(first)
				yield* ended === "archived" ? channel.archiveSession : channel.deleteSession
				yield* pass(1)
				yield* reply("3")
				yield* pass(1)
				expect(world.replies).toEqual(replies)
				expect(answer).toBe(3)
				expect((yield* log).filter((entry) => entry.startsWith("failed"))).toEqual(failed)
				expect(yield* failedSessions).toEqual(failed.map(() => first))
				expect(yield* sessions).not.toContain(first)
			}),
		),
)

it.each(["the channel got another agent", "its sender got an identity"] as const)(
	"runs a message once when its receipt was lost and then %s",
	{ timeout: 90_000 },
	(change) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const channel = yield* openChannel(world)
				const { say, reply, pass, log, sessions, settled, workUntil } = channel
				let answer = 0
				world.platform.says = () => `Answer ${++answer}`
				yield* say("1")
				yield* pass(1)
				const [first = "none"] = yield* sessions
				let lost = 0
				world.platform.taken = Effect.suspend(() => {
					lost += 1
					world.platform.taken = Effect.void
					return Effect.die(new Error("The receipt was lost."))
				})
				yield* reply("2")
				yield* workUntil(() => lost === 1)
				yield* settled(first)
				yield* change === "the channel got another agent"
					? channel.replaceAgent
					: channel.link("UONE")
				yield* pass(1)
				expect(world.replies).toEqual(["Answer 1", "Answer 2"])
				yield* reply("3")
				yield* pass(1)
				expect(world.replies).toEqual(["Answer 1", "Answer 2", "Answer 3"])
				expect(answer).toBe(3)
				expect(yield* sessions).not.toContain(first)
				expect((yield* log).filter((entry) => entry.startsWith("failed"))).toEqual([])
			}),
		),
)

it(
	"runs a message once when its receipt was lost and its turn ended the session that took the thread",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const channel = yield* openChannel(world)
				const { say, reply, pass, log, storeModel, settled, workUntil } = channel
				yield* say("1")
				yield* pass(1)
				yield* storeModel("nobody/serves-this")
				const holder = yield* channel.openSession
				const thread = yield* channel.giveThread(holder, "Monday report")
				let lost = 0
				world.platform.taken = Effect.suspend(() => {
					lost += 1
					world.platform.taken = Effect.void
					return Effect.die(new Error("The receipt was lost."))
				})
				yield* reply("2", "UONE", thread)
				yield* workUntil(() => lost === 1)
				yield* settled(holder, "terminated")
				yield* storeModel("gpt-4o-mini")
				yield* pass(1)
				expect(world.replies).toEqual([
					"ok",
					"Monday report",
					"I stopped before I could finish that request. You can ask again.",
				])
				expect((yield* log).filter((entry) => entry.startsWith("failed"))).toEqual([
					"failed turn_failed",
				])
				// The thread is free again, so asking again is answered.
				yield* reply("3", "UONE", thread)
				yield* pass(1)
				expect(world.replies.slice(3)).toEqual(["ok"])
			}),
		),
)

it.each([
	{ session: "live", replies: ["Answer 1", "Answer 2", "Answer 3"] },
	{ session: "archived", replies: ["Answer 1", "Answer 2", "Answer 3"] },
	{ session: "deleted", replies: ["Answer 1", "Answer 2"] },
] as const)(
	"takes a message that v0.0.9 stored and whose session is $session after the update",
	{ timeout: 90_000 },
	({ session, replies }) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const channel = yield* openChannel(world)
				const { say, reply, pass, agedMessages, sessions, failedSessions } = channel
				let answer = 0
				world.platform.says = () => `Answer ${++answer}`
				yield* say("1")
				yield* pass(1)
				const [first] = yield* sessions
				yield* reply("2")
				yield* agedMessages
				if (session !== "live") {
					yield* session === "archived" ? channel.archiveSession : channel.deleteSession
				}
				yield* pass(1)
				yield* reply("3")
				yield* pass(1)
				expect(world.replies).toEqual(replies)
				const [now] = yield* sessions
				expect(now === first).toBe(session === "live")
				// Nobody can tell whether the deleted session had the message, so it is not run again.
				expect(yield* failedSessions).toEqual(session === "deleted" ? [first] : [])
			}),
		),
)

it(
	"opens one new session when the channel stops between opening it and handing the message over",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, pass, archiveSession, opened, log } = yield* openChannel(world)
				yield* say("1")
				yield* pass(1)
				yield* archiveSession
				let stops = 0
				world.platform.handing = () =>
					++stops === 1 ? Effect.die(new Error("The channel stopped here.")) : Effect.void
				yield* reply("2")
				yield* pass(1)
				expect(stops).toBe(2)
				expect(world.replies).toEqual(["ok", "ok"])
				expect(yield* opened).toBe(2)
				expect((yield* log).toSorted()).toEqual(["received", "received", "replied", "replied"])
			}),
		),
)

it(
	"finds the session of a chat that had twenty archived ones without asking them",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, archiveSession, sessions, workUntil } = yield* openChannel(world)
				yield* say("1")
				yield* workUntil(() => world.replies.length === 1)
				for (let round = 1; round <= 20; round++) {
					yield* archiveSession
					world.asked.length = 0
					yield* reply(String(100 + round))
					yield* workUntil(() => world.replies.length === round + 1)
					// The one just archived, and the new one.
					expect(new Set(world.asked).size).toBeLessThanOrEqual(2)
				}
				world.asked.length = 0
				yield* reply("200")
				yield* workUntil(() => world.replies.length === 22)
				expect([...new Set(world.asked)]).toEqual(yield* sessions)
			}),
		),
)

const cannotGoOn =
	"I can't go on in this conversation. Whoever runs this assistant can start a new one."

it.each([
	{ answer: "unavailable", notices: 1, failed: [] },
	{ answer: "refused", notices: 0, failed: ["failed reply_refused"] },
	{ answer: "stop", notices: 0, failed: ["failed reply_unconfirmed"] },
] as const)(
	"tells the person once that a chat cannot go on, when the platform's first answer is $answer",
	{ timeout: 90_000 },
	({ answer, notices, failed }) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, pass, storeModel, log } = yield* openChannel(world)
				yield* storeModel("nobody/serves-this")
				yield* say("1")
				yield* pass(1)
				expect(world.replies).toEqual([cannotGoOn])
				let tries = 0
				world.platform.answers = (text) => {
					if (text !== cannotGoOn || ++tries > 1) {
						return undefined
					}
					if (answer === "stop") {
						throw new Error("The channel stopped during the send.")
					}
					return { status: answer }
				}
				yield* reply("2")
				yield* pass(3)
				expect(world.replies.slice(1)).toEqual(Array.from({ length: notices }, () => cannotGoOn))
				expect(
					(yield* log)
						.filter((entry) => entry.startsWith("failed") && entry !== "failed turn_failed")
						.toSorted(),
				).toEqual([...failed, "failed session_unavailable"])
				expect(yield* log).not.toContain("replied")
			}),
		),
)

it(
	"names the session that a failed turn ended for each message, until somebody archives it",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const channel = yield* openChannel(world)
				const { say, reply, pass, storeModel, archiveSession, log, sessions, failedSessions } =
					channel
				yield* storeModel("nobody/serves-this")
				yield* say("1")
				yield* pass(1)
				const [ended] = yield* sessions
				expect(yield* log).toContain("failed turn_failed")
				yield* storeModel("gpt-4o-mini")
				yield* reply("2")
				yield* pass(1)
				expect((yield* log).filter((entry) => entry.startsWith("failed")).toSorted()).toEqual([
					"failed session_unavailable",
					"failed turn_failed",
				])
				expect(yield* failedSessions).toEqual([ended, ended])
				expect(world.replies).toEqual([cannotGoOn, cannotGoOn])
				yield* archiveSession
				yield* reply("3")
				yield* pass(1)
				expect(world.replies.at(-1)).toBe("ok")
				expect(yield* sessions).not.toContain(ended)
			}),
		),
)

it("opens no new session after a spend limit stopped one", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { say, reply, limitSpend, pass, sessions, opened } = yield* openChannel(world)
			yield* limitSpend(1)
			world.platform.tokens = 10_000
			yield* say("1")
			yield* pass(1)
			const before = yield* sessions
			expect(before).toHaveLength(1)
			yield* reply("2")
			yield* pass(1)
			expect(yield* sessions).toEqual(before)
			expect(yield* opened).toBe(1)
			expect(world.replies).toEqual([
				"ok",
				"I can't answer now: a usage limit was reached. Whoever runs this assistant can raise it.",
			])
		}),
	),
)

it("keeps the approval of an archived session out of the chat's new one", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { say, reply, approve, archiveSession, pass, sessions } = yield* openChannel(world)
			world.platform.asks = 1
			yield* say("1")
			yield* pass(1)
			const [first] = yield* sessions
			yield* archiveSession
			world.platform.asks = 0
			world.platform.says = () => "From the new session"
			yield* reply("2")
			yield* pass(1)
			expect(world.replies.at(-1)).toBe("From the new session")
			const after = world.replies.length
			yield* approve(0)
			yield* pass(1)
			expect(world.replies.slice(after)).toHaveLength(1)
			expect(world.replies.at(-1)).not.toContain("Approved")
			expect(yield* sessions).not.toContain(first)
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

const asking = "I need approval to use publish"
const request = "Request to use publish\n\n"
const approved = `${request}Approved.`

it.each([{ status: "throttled" }, { status: "unavailable" }] as const)(
	"asks for approval once the platform stops answering %o, and the first request's button still works",
	{ timeout: 90_000 },
	(failure) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, pass, passed, log } = yield* openChannel(world)
				world.platform.asks = 1
				world.platform.answers = () => (passed() < 5 * 60_000 ? failure : undefined)
				yield* say("1")
				yield* pass(4)
				expect(world.replies).toHaveLength(0)
				yield* pass(6)
				expect(world.replies).toEqual([expect.stringContaining(asking)])
				expect(world.platform.buttons.length).toBeGreaterThan(2)
				expect(new Set(world.platform.buttons.map(String)).size).toBe(1)
				yield* approve(0)
				yield* pass(1)
				expect(world.replies.slice(1)).toEqual([approved, "ok"])
				expect((yield* log).toSorted()).toEqual(["received", "replied"])
			}),
		),
)

it(
	"asks for approval once when the platform's answer is lost, and logs that it may not be shown",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, pass, log, failedSessions, sessions } = yield* openChannel(world)
				world.platform.asks = 1
				world.platform.answers = (text) =>
					text.includes(asking) ? { status: "uncertain" } : undefined
				yield* say("1")
				yield* pass(3)
				expect(world.platform.buttons).toHaveLength(1)
				expect((yield* log).toSorted()).toEqual(["failed reply_unconfirmed", "received"])
				expect(yield* failedSessions).toEqual(yield* sessions)
				yield* approve(0)
				yield* pass(1)
				expect(world.replies).toEqual([approved, "ok"])
			}),
		),
)

it(
	"asks for no approval that was given in the session during an outage, and still for the other call",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, approveBySession, pass, passed, log } = yield* openChannel(world)
				world.platform.asks = 2
				world.platform.answers = () =>
					passed() < 3 * 60_000 ? { status: "unavailable" } : undefined
				yield* say("1")
				yield* pass(2)
				yield* approveBySession
				yield* pass(6)
				expect(world.replies).toEqual([expect.stringContaining(asking)])
				yield* approve(world.platform.buttons.length - 1)
				yield* pass(1)
				expect(world.replies.slice(1)).toEqual([approved, "ok"])
				expect((yield* log).toSorted()).toEqual(["received", "replied"])
			}),
		),
)

it(
	"gives an approval request up after the tries of a reply, and logs which session waits",
	{ timeout: 120_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, pass, log, failedSessions, sessions } = yield* openChannel(world)
				world.platform.asks = 1
				world.platform.answers = () => ({ status: "unavailable" })
				yield* say("1")
				yield* pass(25)
				expect(world.platform.buttons).toHaveLength(11)
				expect((yield* log).toSorted()).toEqual(["failed reply_unavailable", "received"])
				expect(yield* failedSessions).toEqual(yield* sessions)
			}),
		),
)

it(
	"asks in text where the platform refuses buttons, again after an outage, and never after a stop during the send",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, pass, log } = yield* openChannel(world)
				world.platform.asks = 1
				const texts: Array<string> = []
				world.platform.answers = (text) => {
					if (world.platform.buttons.length > texts.length && texts.length === 0) {
						texts.push(text)
						return { status: "refused" }
					}
					texts.push(text)
					if (texts.length === 2) {
						return { status: "throttled" }
					}
					throw new Error("The channel stopped here.")
				}
				yield* say("1")
				yield* pass(3)
				expect(world.platform.buttons).toHaveLength(1)
				expect(texts).toHaveLength(3)
				expect(texts.at(-1)).toContain("Someone with access to this workspace can approve")
				expect((yield* log).toSorted()).toEqual(["failed reply_unconfirmed", "received"])
			}),
		),
)

it(
	"keeps a button working that a failed answer did post, when the next try is refused",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, pass, log } = yield* openChannel(world)
				world.platform.asks = 1
				const answers: Array<ChannelSendFailure> = [
					{ status: "unavailable" },
					{ status: "refused" },
				]
				world.platform.answers = () => answers.shift()
				yield* say("1")
				yield* pass(3)
				expect(world.platform.buttons).toHaveLength(2)
				expect(world.replies).toEqual([
					expect.stringContaining("Someone with access to this workspace can approve"),
				])
				yield* approve(0)
				yield* pass(1)
				expect(world.replies.slice(1)).toEqual([approved, "ok"])
				yield* approve(0)
				yield* pass(1)
				expect(world.replies.filter((text) => text === "ok")).toHaveLength(1)
				expect((yield* log).toSorted()).toEqual(["received", "replied"])
			}),
		),
)

it("asks about two waiting calls in order after an outage, once each", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { say, approve, pass, passed, log } = yield* openChannel(world)
			world.platform.asks = 2
			world.platform.answers = () =>
				passed() < 2 * 60_000 ? { status: "throttled", retryAfterMs: 50_000 } : undefined
			yield* say("1")
			yield* pass(4)
			expect(world.replies).toEqual([
				expect.stringContaining(asking),
				expect.stringContaining(asking),
			])
			expect(world.platform.buttons.length).toBeLessThan(7)
			expect(new Set(world.platform.buttons.map(String)).size).toBe(2)
			yield* approve(world.platform.buttons.length - 1)
			yield* approve(0)
			yield* pass(1)
			expect(world.replies.slice(2)).toEqual([approved, approved, "ok"])
			expect((yield* log).toSorted()).toEqual(["received", "replied"])
		}),
	),
)

it(
	"tells a chat nothing when a button of its open request is pressed in another chat",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, pass } = yield* openChannel(world)
				world.platform.asks = 1
				world.platform.edits = false
				yield* say("1")
				yield* pass(1)
				expect(world.replies).toEqual([expect.stringContaining(asking)])
				yield* approve(0, "UTWO")
				yield* pass(1)
				expect(world.replies).toHaveLength(1)
				yield* approve(0)
				yield* pass(1)
				expect(world.replies.slice(1)).toEqual([approved, "ok"])
			}),
		),
)

it(
	"tells a chat nothing when a button is pressed while the workspace is being erased",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, beginErasing, held, pass } = yield* openChannel(world)
				world.platform.asks = 1
				world.platform.edits = false
				yield* say("1")
				yield* pass(1)
				yield* approve(0)
				expect(yield* held).toContain("press:")
				yield* beginErasing
				yield* pass(1)
				expect(yield* held).not.toContain("press:")
				expect(world.replies).toEqual([expect.stringContaining(asking)])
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

it.each([
	{ length: 16_384, cut: false },
	{ length: 16_385, cut: true },
])(
	"says at the end of an answer of $length characters whether a rest is missing: $cut",
	{ timeout: 90_000 },
	({ length, cut }) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, pass } = yield* openChannel(world)
				world.platform.says = () => "a".repeat(length)
				yield* say("1")
				yield* pass(1)
				expect(world.replies.length).toBeGreaterThan(1)
				const note = "\n\n(The rest was too long for this chat.)"
				expect(world.replies.filter((text) => text.includes(note))).toHaveLength(cut ? 1 : 0)
				expect(world.replies.at(-1)?.endsWith(note)).toBe(cut)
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

it.each([
	{ reason: "reply_refused", answer: { status: "refused" } },
	{ reason: "reply_unconfirmed", answer: { status: "uncertain" } },
	{ reason: "reply_unconfirmed", answer: "stop" },
	{ reason: "credential_unavailable", answer: "ended" },
	{ reason: "message_expired", answer: "expired" },
] as const)(
	"names the session of an answer that did not arrive: $reason after $answer",
	{ timeout: 90_000 },
	({ reason, answer }) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, pass, skip, log, failedSessions, sessions, held } = yield* openChannel(world)
				if (answer === "ended" || answer === "expired") {
					world.platform.taken = Effect.sync(() => {
						world.platform.access = answer === "ended" ? "ended" : "unavailable"
					})
				} else {
					world.platform.answers = () => {
						if (answer === "stop") {
							throw new Error("The channel stopped here.")
						}
						return answer
					}
				}
				yield* say("1")
				yield* pass(1)
				if (answer === "expired") {
					yield* skip(25)
					yield* pass(1)
				}
				expect((yield* log).toSorted()).toEqual([`failed ${reason}`, "received"])
				const [session = "none"] = yield* sessions
				expect(yield* failedSessions).toEqual([session])
				expect(yield* held).not.toContain('"state":"sending"')
			}),
		),
)

it(
	"keeps the name of the tool in an answered message, and nothing the call was made with",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, pass } = yield* openChannel(world)
				world.platform.asks = 1
				world.platform.input = { note: "<!channel>" }
				yield* say("1")
				yield* pass(1)
				yield* approve(0)
				yield* pass(1)
				expect(world.replies.slice(1)).toEqual([approved, "ok"])
			}),
		),
)

it(
	"leaves a tool's name out of an answered message when its server put markup in it",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, pass } = yield* openChannel(world)
				world.platform.asks = 1
				world.platform.markup = true
				yield* say("1")
				yield* pass(1)
				expect(world.replies).toEqual([expect.stringContaining("<!channel> publish")])
				yield* approve(0)
				yield* pass(1)
				expect(world.replies.slice(1)).toEqual(["Approved.", "ok"])
			}),
		),
)

it.each(["buttons", "text"] as const)(
	"names the moment a waiting call ends in a request that arrives late: %s",
	{ timeout: 90_000 },
	(shown) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, pass, passed, setClock, limitAnswers } = yield* openChannel(world)
				yield* limitAnswers(20 * 60)
				yield* setClock("2027-12-27T14:32:05Z")
				world.platform.asks = 2
				const reachable = passed() + 4 * 60_000
				const noticed = (text: string) => text.includes("Someone with access to this workspace")
				world.platform.answers = (text) =>
					passed() < reachable
						? { status: "unavailable" }
						: shown === "text" && !noticed(text)
							? { status: "refused" }
							: undefined
				yield* say("1")
				yield* pass(10)
				const [first = ""] = world.replies
				expect(noticed(first)).toBe(shown === "text")
				// The agent asks within its first minute, however late the request arrives.
				expect(
					["14:52", "14:53"].filter((time) => first.includes(`Answer by 27 Dec, ${time} UTC.`)),
				).toHaveLength(1)
			}),
		),
)

it(
	"says that a request expired when its button is pressed a day later, and runs nothing",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, skip, pass, setClock } = yield* openChannel(world)
				yield* setClock("2027-12-27T14:32:05Z")
				world.platform.asks = 1
				yield* say("1")
				yield* pass(1)
				expect(world.replies).toEqual([expect.stringContaining("Answer by 28 Dec, 14:32 UTC.")])
				yield* skip(25)
				yield* pass(1)
				yield* approve(0)
				yield* pass(1)
				expect(world.replies.slice(1)).toEqual([
					`${request}This request expired: nobody answered it here within 24 hours. Someone with access to this workspace can still approve or deny it.`,
				])
			}),
		),
)

it(
	"keeps nothing of what was asked, so a press after the session was deleted cannot show it",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, approve, deleteSession, held, pass } = yield* openChannel(world)
				const secretNote = "the-word-of-the-day"
				world.platform.asks = 1
				world.platform.input = { note: secretNote }
				yield* say("1")
				yield* pass(1)
				expect(world.replies).toEqual([expect.stringContaining(secretNote)])
				expect(yield* held).toContain("approval:")
				expect(yield* held).not.toContain(secretNote)
				yield* deleteSession
				yield* approve(0)
				expect(yield* held).not.toContain(secretNote)
				yield* pass(1)
				expect(world.replies.slice(1)).toEqual(["This request can no longer be answered."])
				expect(yield* held).not.toContain(secretNote)
			}),
		),
)

it("repeats the answer at a second press, until the session is deleted", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { say, approve, deleteSession, pass } = yield* openChannel(world)
			world.platform.asks = 1
			yield* say("1")
			yield* pass(1)
			yield* approve(0)
			yield* pass(1)
			expect(world.replies.slice(1)).toEqual([approved, "ok"])
			yield* approve(0, "UONE", 1)
			yield* pass(1)
			expect(world.replies.slice(3)).toEqual([approved])
			yield* deleteSession
			yield* approve(0, "UONE", 2)
			yield* pass(1)
			expect(world.replies.slice(4)).toEqual(["This request can no longer be answered."])
		}),
	),
)

/** Hands over the events the workspace's webhooks took, and what happens at each try to publish one. */
const listen = (world: World, attempt: (tries: number) => Effect.Effect<void>) => {
	const heard = { tries: 0, events: [] as Array<string>, ids: new Set<string>() }
	world.webhooks.publish = (event) =>
		Effect.suspend(() => {
			heard.ids.add(event.event_id)
			return Effect.andThen(
				attempt(++heard.tries),
				Effect.sync(() => void heard.events.push(event.event_type)),
			)
		})
	return heard
}

it.each([
	["the channel stops as it publishes it", Effect.interrupt],
	["publishing it fails", Effect.die(new Error("The webhooks could not be read."))],
])(
	"still tells the webhooks of a failed reply and a new identity, once each, when %s",
	{ timeout: 90_000 },
	(_, fault) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, link, pass, log, held } = yield* openChannel(world)
				const heard = listen(world, (tries) => (tries <= 2 ? fault : Effect.void))
				world.platform.answers = () => ({ status: "refused" })
				yield* link("UONE")
				yield* say("1")
				yield* pass(1)
				expect(heard.events.toSorted()).toEqual([
					"inbound_channel.delivery_failed",
					"inbound_channel.identity_created",
				])
				expect(heard.ids.size).toBe(2)
				expect((yield* log).toSorted()).toEqual(["failed reply_refused", "received"])
				expect(yield* held).not.toContain("webhook-event:")
			}),
		),
)

it(
	"owes no answer to a message that was taken back while it waited, and answers the next one",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, write, unqueue, pass, skip, log } = yield* openChannel(world)
				const thinking = Promise.withResolvers<void>()
				world.platform.thinks = thinking.promise
				yield* say("1")
				yield* pass(1)
				yield* reply("2")
				yield* pass(1)
				yield* unqueue("taken back")
				thinking.resolve()
				yield* pass(1)
				expect(world.replies).toEqual(["ok"])
				world.platform.says = () => "for the console"
				yield* write("From the console")
				yield* pass(1)
				world.platform.says = () => "third"
				yield* reply("3")
				yield* pass(1)
				yield* skip(24)
				yield* pass(6)
				expect(world.replies).toEqual(["ok", "third"])
				expect((yield* log).toSorted()).toEqual([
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
	"answers a waiting message once from the running turn that it was steered to",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, write, unqueue, pass, skip, log } = yield* openChannel(world)
				yield* say("1")
				yield* pass(1)
				const thinking = Promise.withResolvers<void>()
				world.platform.thinks = thinking.promise
				yield* write("From the console")
				yield* reply("2")
				yield* pass(1)
				world.platform.steers = true
				yield* unqueue("steered")
				world.platform.says = () => "second"
				thinking.resolve()
				yield* pass(1)
				yield* skip(24)
				yield* pass(6)
				expect(world.replies).toEqual(["ok", "second"])
				expect((yield* log).toSorted()).toEqual(["received", "received", "replied", "replied"])
			}),
		),
)

it(
	"answers once when a message is steered to the turn of another message of its chat",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, unqueue, pass, skip, log } = yield* openChannel(world)
				const thinking = Promise.withResolvers<void>()
				world.platform.thinks = thinking.promise
				yield* say("1")
				yield* pass(1)
				yield* reply("2")
				yield* pass(1)
				world.platform.steers = true
				yield* unqueue("steered")
				world.platform.says = () => "both"
				thinking.resolve()
				yield* pass(1)
				yield* skip(24)
				yield* pass(6)
				expect(world.replies).toEqual(["both"])
				expect((yield* log).toSorted()).toEqual(["received", "received", "replied"])
			}),
		),
)

it(
	"sends no answer for a message that was taken back from a turn that another message keeps",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, write, unqueue, pass, log } = yield* openChannel(world)
				const thinking = Promise.withResolvers<void>()
				world.platform.thinks = thinking.promise
				yield* say("1")
				yield* pass(1)
				yield* reply("2")
				yield* pass(1)
				yield* write("From the console")
				yield* unqueue("taken back")
				thinking.resolve()
				yield* pass(2)
				expect(world.replies).toEqual(["ok"])
				expect((yield* log).toSorted()).toEqual(["received", "received", "replied"])
			}),
		),
)

it.each([
	["says once that it stopped", "a message of the chat had joined", false],
	["says nothing", "the chat's message was taken back", true],
] as const)(
	"%s when the session is archived in a turn from outside the channel that %s",
	{ timeout: 90_000 },
	(_, __, takenBack) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { say, reply, write, unqueue, archiveSession, pass, skip, log } =
					yield* openChannel(world)
				yield* say("1")
				yield* pass(1)
				const thinking = Promise.withResolvers<void>()
				world.platform.thinks = thinking.promise
				world.platform.says = () => "for the console"
				yield* write("From the console")
				world.platform.steers = !takenBack
				yield* reply("2")
				yield* pass(1)
				if (takenBack) {
					yield* unqueue("taken back")
				}
				yield* archiveSession
				thinking.resolve()
				yield* pass(1)
				yield* skip(24)
				yield* pass(6)
				expect(world.replies).toEqual(
					takenBack
						? ["ok"]
						: ["ok", "I stopped before I could finish that request. You can ask again."],
				)
				expect((yield* log).toSorted()).toEqual([
					...(takenBack ? [] : ["failed turn_failed"]),
					"received",
					"received",
					"replied",
				])
			}),
		),
)

it("gives an event up after a day of failed tries", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { link, pass, skip, held } = yield* openChannel(world)
			const heard = listen(world, () => Effect.die(new Error("The webhooks could not be read.")))
			yield* link("UONE")
			yield* pass(1)
			yield* skip(23)
			yield* pass(1)
			expect(yield* held).toContain("webhook-event:")
			yield* skip(2)
			yield* pass(1)
			expect(yield* held).not.toContain("webhook-event:")
			const { tries } = heard
			yield* skip(24)
			yield* pass(1)
			expect(heard.tries).toBe(tries)
		}),
	),
)

it.each(["revoke", "eraseWorkspace"] as const)(
	"publishes nothing that still waits after %s",
	{ timeout: 90_000 },
	(end) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const channel = yield* openChannel(world)
				const heard = listen(world, (tries) =>
					tries === 1 ? Effect.die(new Error("The webhooks could not be read.")) : Effect.void,
				)
				yield* channel.link("UONE")
				yield* world.host.fire
				yield* channel.skip(0.001)
				yield* world.host.fire
				expect(heard.tries).toBe(1)
				yield* channel[end]
				yield* channel.pass(1)
				expect(heard.events).toEqual([])
				expect(yield* channel.held).not.toContain("webhook-event:")
			}),
		),
)

it(
	"says not to repeat a test of a channel that opened a session in a full workspace",
	{ timeout: 90_000 },
	() =>
		inWorld((world) => {
			const thinking = Promise.withResolvers<void>()
			return Effect.gen(function* () {
				world.platform.thinks = thinking.promise
				const { workspace, make, target } = yield* openWorkspace(world, "Full")
				const channel = channelIn(
					yield* make("/v1/inbound_channels", { ...target, signing_secret: secret }),
				)
				const limited = yield* world.call("POST", `/v1/workspaces/${workspace}`, {
					limits: { max_running_sessions: 1 },
				})
				expect(limited.status).toBe(200)
				const { agent_id: agent, environment_id } = target
				yield* make("/v1/sessions", {
					agent,
					environment_id,
					initial_events: [{ type: "user.message", content: [{ type: "text", text: "Hold" }] }],
				})
				const tested = yield* world.call(
					"POST",
					`/v1/inbound_channels/${channel.id}/test`,
					{ text: "Dry run" },
					workspace,
				)
				expect(tested).toMatchObject({
					status: 429,
					body: { error: { code: "workspace_concurrency_limited" } },
					repeat: "false",
				})
				const sessions = yield* world.call("GET", "/v1/sessions", undefined, workspace)
				const opened = yield* Schema.decodeUnknownEffect(Events)(sessions.body).pipe(Effect.orDie)
				expect(opened.data).toHaveLength(2)
			}).pipe(Effect.ensuring(Effect.sync(() => thinking.resolve())))
		}),
)
