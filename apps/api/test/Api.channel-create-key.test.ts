import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { channelIn, inWorld, message, openWorkspace, rowsOf } from "./helpers/ChannelWorld.ts"

const secret = "signing-secret-of-a-keyed-channel"
const path = "/v1/inbound_channels"

it("makes one channel per Idempotency-Key, and answers a repeat without asking the vendor again", () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { workspace, target } = yield* openWorkspace(world, "Keyed")
			let checks = 0
			world.checks.before = Effect.sync(() => void (checks += 1))
			const create = (body: unknown, key = "one") => world.call("POST", path, body, workspace, key)
			const listed = Effect.map(world.call("GET", path, undefined, workspace), ({ body }) =>
				rowsOf(body),
			)
			const body = { ...target, signing_secret: secret }

			expect((yield* create({ ...body, agent_id: `agent_${"0".repeat(64)}` })).status).toBe(404)
			const both = yield* Effect.all([create(body), create(body)], { concurrency: 2 })
			const [made] = both
			const { id, path: address } = channelIn(made.body)
			expect(both).toEqual([made, made])
			expect(made.status).toBe(201)
			expect(yield* create(body)).toEqual(made)
			expect(checks).toBe(1)
			expect(yield* listed).toBe(1)
			expect(yield* world.deliver(address, secret, message("1760000000.000001", "U1", "Hi"))).toBe(
				200,
			)

			for (const other of [{ signing_secret: `${secret}-2` }, { senders: { type: "linked" } }]) {
				expect(yield* create({ ...body, ...other })).toMatchObject({
					status: 409,
					body: { error: { code: "idempotency_key_reused" } },
				})
			}
			expect(yield* listed).toBe(1)
			expect(JSON.stringify(made.body)).not.toContain(secret)

			const { application_id: _, credential: __, ...app } = target
			const pending = yield* create(app, "two")
			expect(pending.status).toBe(201)
			expect(yield* create(app, "two")).toEqual(pending)
			expect(yield* listed).toBe(2)

			expect((yield* world.call("DELETE", `${path}/${id}`, undefined, workspace)).status).toBe(200)
			expect((yield* create(body)).status).toBe(404)
			expect(yield* listed).toBe(1)
		}),
	))
