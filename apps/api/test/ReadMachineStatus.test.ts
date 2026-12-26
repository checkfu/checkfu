import { describe, expect, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import { readMachineStatus } from "../src/Workspace/ReadMachineStatus.ts"

describe("reading what a session's machine is doing", () => {
	const services = [{ name: "web", state: "ready" as const, restarts: 0, log_tail: "" }]
	const lacks = (method: string) =>
		Effect.die(new Error(`The RPC receiver does not implement the method "${method}".`))

	it.effect("takes the workspace's own answer", () =>
		Effect.gen(function* () {
			const status = { services, machine: { state: "asleep" as const }, working: true }
			expect(
				yield* readMachineStatus({ machineStatus: () => Effect.succeed(status) }, "sess_new"),
			).toEqual(status)
		}),
	)

	it.effect("asks a workspace on v0.0.9 for its services and does not call it working", () =>
		Effect.gen(function* () {
			const asked: Array<string> = []
			const read = (serviceStatus: Effect.Effect<typeof services>) =>
				readMachineStatus(
					{
						machineStatus: () => lacks("machineStatus"),
						serviceStatus: (id) => {
							asked.push(id)
							return serviceStatus
						},
					},
					"sess_old",
				)
			expect(yield* read(Effect.succeed(services))).toEqual({
				services,
				machine: { state: "unreadable" },
				working: false,
			})
			for (const unanswered of [
				lacks("serviceStatus"),
				Effect.die(new Error("Network connection lost.")),
			]) {
				expect(yield* read(unanswered)).toEqual({
					services: [],
					machine: { state: "unreadable" },
					working: false,
				})
			}
			expect(asked).toEqual(["sess_old", "sess_old", "sess_old"])
		}),
	)

	it.effect("still ends on any other failure of the workspace", () =>
		Effect.gen(function* () {
			const lost = yield* Effect.sandbox(
				readMachineStatus(
					{
						machineStatus: () => Effect.die(new Error("Network connection lost.")),
						serviceStatus: () => Effect.succeed(services),
					},
					"sess_lost",
				),
			).pipe(Effect.flip)
			expect(Cause.pretty(lost)).toContain("Network connection lost.")
		}),
	)
})
