import { generateKeyPairSync, sign } from "node:crypto"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { afterEach, expect, it, vi } from "vitest"
import { channelIn, inWorld, message, openWorkspace } from "./helpers/ChannelWorld.ts"
import type { World } from "./helpers/ChannelWorld.ts"

const secret = "signing-secret-of-notices"
const notice = "I could not take that message. You can try again later."

const openChannel = (world: World) =>
	Effect.gen(function* () {
		const { workspace, make, target } = yield* openWorkspace(world, "Notices")
		const { id, path } = channelIn(
			yield* make("/v1/inbound_channels", { ...target, signing_secret: secret }),
		)
		const change = (method: string, resource: string, body?: unknown) =>
			Effect.map(world.call(method, resource, body, workspace), ({ status, body: answer }) => {
				expect(status, JSON.stringify(answer)).toBe(200)
			})
		return {
			/** Leaves the channel without an Agent that can open a session. */
			archiveAgent: change("POST", `/v1/agents/${target.agent_id}/archive`),
			pause: change("POST", `/v1/workspaces/${workspace}`, {
				admission: { new_work: "paused" },
			}),
			revoke: change("DELETE", `/v1/inbound_channels/${id}`),
			deliver: (text: string) =>
				world.deliver(path, secret, message("1760000001.000001", "UONE", text)),
		}
	})

/** Runs what is due for long enough that a second notice would show. */
const run = (world: World, seconds = 5) =>
	world.host.fire.pipe(
		Effect.repeat({ times: seconds * 10, schedule: Schedule.spaced("100 millis") }),
		Effect.asVoid,
	)
const forward = (ms: number) => {
	const now = Date.now
	vi.spyOn(Date, "now").mockImplementation(() => now() + ms)
}

afterEach(() => vi.restoreAllMocks())

it("tells the sender once that no session could take the message", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { archiveAgent, deliver } = yield* openChannel(world)
			yield* archiveAgent
			expect(yield* deliver("Hello")).toBe(200)
			yield* run(world)
			expect(yield* deliver("Hello")).toBe(200)
			yield* run(world)
			expect(world.replies).toEqual([notice])
		}),
	),
)

it("tells the sender that a message expired before a session took it", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { deliver } = yield* openChannel(world)
			world.credential.now = Effect.succeed("unavailable")
			expect(yield* deliver("Hello")).toBe(200)
			yield* run(world, 2)
			world.credential.now = Effect.succeed("active")
			forward(10 * 60_000)
			yield* run(world)
			expect(world.replies).toEqual([notice])
		}),
	),
)

it("tells the sender once that a message is too long", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { deliver } = yield* openChannel(world)
			const long = "x".repeat(MAX_MESSAGE_TEXT_LENGTH + 1)
			expect(yield* deliver(long)).toBe(200)
			yield* run(world, 3)
			expect(yield* deliver(long)).toBe(200)
			yield* run(world, 3)
			expect(world.replies).toEqual([
				"That message is too long for me to read. You can send a shorter one.",
			])
		}),
	),
)

it.each(["paused workspace", "ended credential", "revoked channel"] as const)(
	"says nothing in the chat about a message to a %s",
	{ timeout: 90_000 },
	(state) =>
		inWorld((world) =>
			Effect.gen(function* () {
				const { archiveAgent, pause, revoke, deliver } = yield* openChannel(world)
				yield* archiveAgent
				if (state === "paused workspace") {
					yield* pause
				}
				if (state === "ended credential") {
					world.credential.now = Effect.succeed("ended")
				}
				expect(yield* deliver("Hello")).toBe(200)
				if (state === "revoked channel") {
					yield* revoke
				}
				yield* run(world)
				expect(world.replies).toEqual([])
			}),
		),
)

it("ends the wait that Discord shows with the same notice", { timeout: 90_000 }, () =>
	inWorld((world) =>
		Effect.gen(function* () {
			const { publicKey, privateKey } = generateKeyPairSync("ed25519")
			const verifyKey = publicKey.export({ format: "der", type: "spki" }).subarray(-32)
			const application = "1100000000000000001"
			world.application.json = {
				id: application,
				verify_key: verifyKey.toString("hex"),
				bot: { id: "1100000000000000002" },
			}
			const { workspace, make, target } = yield* openWorkspace(world, "Discord")
			const { application_id: _slack, ...input } = target
			const { path } = channelIn(
				yield* make("/v1/inbound_channels", {
					...input,
					type: "discord",
					signing_secret: verifyKey.toString("hex"),
				}),
			)
			yield* world.call("POST", `/v1/agents/${target.agent_id}/archive`, undefined, workspace)
			const command = (id: string, text: string) => {
				const raw = JSON.stringify({
					type: 2,
					id,
					application_id: application,
					channel_id: "1300000000000000001",
					token: "interaction-token",
					context: 1,
					user: { id: "42" },
					data: { name: "ask", options: [{ name: "text", type: 3, value: text }] },
				})
				const timestamp = String(Math.floor(Date.now() / 1000))
				return world.send(path, raw, {
					"x-signature-timestamp": timestamp,
					"x-signature-ed25519": sign(null, Buffer.from(timestamp + raw), privateKey).toString(
						"hex",
					),
				})
			}
			expect((yield* command("1600000000000000001", "Hello")).body).toEqual({ type: 5 })
			yield* run(world)
			expect(world.replies).toEqual([notice])
			const long = "x".repeat(MAX_MESSAGE_TEXT_LENGTH + 1)
			expect((yield* command("1600000000000000002", long)).body).toMatchObject({
				type: 4,
				data: { content: "That message is too long for me to read. You can send a shorter one." },
			})
			yield* run(world, 3)
			expect(world.replies).toEqual([notice])
		}),
	),
)
