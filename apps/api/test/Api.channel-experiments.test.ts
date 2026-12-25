import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { takesCandidate } from "../src/Session/UnpinnedVersion.ts"
import { channelIn, inWorld, message, openWorkspace } from "./helpers/ChannelWorld.ts"

const Conversations = Schema.Struct({
	data: Schema.Array(
		Schema.Struct({ session_id: Schema.String, sender: Schema.NullOr(Schema.String) }),
	),
})
const Session = Schema.Struct({ agent: Schema.Struct({ version: Schema.Finite }) })
const Arm = Schema.Struct({ version: Schema.Finite, runs: Schema.Finite })
const Experiment = Schema.Struct({
	id: Schema.String,
	confirmation: Schema.String,
	baseline: Arm,
	candidate: Arm,
})

const secret = "signing-secret-of-experiments"

it(
	"splits a channel's new conversations as new sessions are, and moves open ones once the experiment is decided",
	{ timeout: 90_000 },
	() =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { workspace, make, target } = yield* openWorkspace(world, "Experiments")
				const channel = channelIn(
					yield* make("/v1/inbound_channels", { ...target, signing_secret: secret }),
				)
				const call = (method: string, path: string, payload?: unknown) =>
					Effect.map(world.call(method, path, payload, workspace), ({ status, body }) => {
						expect(status, JSON.stringify(body)).toBe(200)
						return body
					})
				const conversations = Effect.map(
					call("GET", `/v1/inbound_channels/${channel.id}/conversations`),
					(body) => Schema.decodeUnknownSync(Conversations)(body).data,
				)
				let said = 0
				/** The first message of each sender, whose thread the later ones continue. */
				const threads = new Map<string, string>()
				const say = (sender: string) =>
					Effect.gen(function* () {
						said += 1
						const ts = `1760000001.00000${said}`
						const delivery = JSON.parse(message(ts, sender, `Message ${said}`))
						const thread_ts = threads.get(sender)
						if (thread_ts === undefined) {
							threads.set(sender, ts)
						} else {
							delivery.event.thread_ts = thread_ts
						}
						expect(yield* world.deliver(channel.path, secret, JSON.stringify(delivery))).toBe(200)
						yield* world.host.fire.pipe(
							Effect.repeat({
								times: 200,
								schedule: Schedule.spaced("100 millis"),
								until: () => world.replies.length === said,
							}),
						)
						expect(world.replies).toHaveLength(said)
					})
				const versions = Effect.gen(function* () {
					const rows = yield* conversations
					expect(rows).toHaveLength(threads.size)
					const read = yield* Effect.forEach(rows, ({ session_id, sender }) =>
						Effect.map(
							call("GET", `/v1/sessions/${session_id}`),
							(body) => [sender, Schema.decodeUnknownSync(Session)(body).agent.version] as const,
						),
					)
					return new Map(read)
				})
				const url = `/v1/agents/${target.agent_id}`
				const experiment = Effect.map(call("GET", `${url}/experiment`), (body) =>
					Schema.decodeUnknownSync(Experiment)(body),
				)
				const change = (type: string) =>
					Effect.flatMap(experiment, ({ confirmation }) =>
						call("POST", `${url}/experiment`, { type, confirmation }),
					)

				yield* say("UOPEN")
				yield* call("POST", url, { target: "draft", name: "Candidate" })
				yield* call("POST", `${url}/experiment`, { type: "plan", share: 50 })
				yield* change("apply")
				const { id } = yield* experiment
				const digest = yield* Digest.Digest
				const sides = yield* Effect.forEach(
					Array.from({ length: 20 }, (_, index) => `USER${index}`),
					(actor) =>
						Effect.map(
							takesCandidate(digest, { id, share: 50 }, { id: "unused", actor }),
							(candidate) => ({ actor, candidate }),
						),
				)
				const given = sides.find(({ candidate }) => candidate)?.actor ?? ""
				const kept = sides.find(({ candidate }) => !candidate)?.actor ?? ""
				yield* say(given)
				yield* say(kept)
				yield* say("UOPEN")
				expect(yield* versions).toEqual(
					new Map([
						["UOPEN", 1],
						[given, 2],
						[kept, 1],
					]),
				)

				const sessions = yield* SessionClient
				for (const { session_id } of yield* conversations) {
					yield* sessions.forSession(session_id).flushTenantOutbox()
				}
				expect(yield* experiment).toMatchObject({
					baseline: { version: 1, runs: 1 },
					candidate: { version: 2, runs: 1 },
				})

				yield* change("promote")
				yield* say("UOPEN")
				yield* say(kept)
				expect(yield* versions).toEqual(
					new Map([
						["UOPEN", 2],
						[given, 2],
						[kept, 2],
					]),
				)
			}),
		),
)
