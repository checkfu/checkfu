import { createPiTestRegistry } from "@checkfu/pi/testing/pi"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { SETUP_DRIVER } from "../src/Workspace/MachineSetup.ts"
import { makeWorkspaceMachine } from "../src/Workspace/WorkspaceMachine.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const TOKEN = "deploy-key-41"

/** A machine whose setup fails after it printed its variables. */
const failingSetup = () => {
	const kept = new Map<string, unknown>()
	const sandbox: Sandbox = {
		incarnation: "1",
		exec: (command) =>
			Effect.succeed(
				command.includes(SETUP_DRIVER)
					? {
							exitCode: 1,
							stdout: `checkfu-setup-step script\nCI is 1\n${TOKEN} refused\n${"x".repeat(1990)}\ncheckfu-setup-failed script 1\n`,
							stderr: "",
						}
					: { exitCode: 0, stdout: "", stderr: "" },
			),
		readFile: () => Effect.succeed(new Uint8Array()),
		readTextFile: () => Effect.succeed(""),
		writeFile: () => Effect.void,
	}
	return makeWorkspaceMachine({
		sandboxes: { open: () => Effect.succeed(sandbox), remove: () => Effect.void },
		key: "sess_1",
		store: {
			get: <A>(key: string) => kept.get(key) as A | undefined,
			put: (key, value) => void kept.set(key, value),
			delete: (key) => void kept.delete(key),
		},
		disk: { headCommitId: () => null, read: () => undefined, replace: async () => {} },
		directory: "/workspace",
		extraDirectories: [],
		stored: {
			readdir: async () => [],
			lstat: async () => {
				throw Object.assign(new Error("none"), { code: "ENOENT" })
			},
			readlink: async () => "",
			readFile: async () => new Blob([]).stream(),
		},
		settled: async () => {},
		touched: () => {},
		setup: () => ({ script: "npm ci" }),
		environment: () => ({ CI: "1", DEPLOY_KEY: TOKEN }),
	})
}

it("hides the values of the environment's variables in the setup output the agent gets", async () => {
	const machine = failingSetup()
	let calls = 0
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) =>
			++calls === 1
				? {
						...makeAssistantReply(model, null, "", 1, 1),
						content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: {} }],
						stopReason: "toolUse",
					}
				: makeAssistantReply(model, null, "Done", 1, 1),
		{
			registry: () => {
				const registry = createPiTestRegistry()
				registry.install({
					name: "machine",
					tools: [
						{
							name: "bash",
							description: "Run a command.",
							parameters: { type: "object", properties: {} },
							execute: async () => {
								const ran = await machine.command(
									["true"],
									{ cwd: "/workspace", seconds: 5 },
									undefined,
								)
								return { output: ran.content }
							},
						},
					],
				})
				return registry
			},
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const session = yield* createIdleSession(fetch)
				yield* sendAndSettle(fetch, session.id, ["go"], 1)
				const response = yield* sendRequest(fetch, {
					method: "GET",
					path: `/v1/sessions/${session.id}/events?limit=100`,
					headers: AUTH_HEADERS,
				})
				const events = yield* Effect.promise(() => response.text())
				expect(events).toContain("setup failed at the setup script")
				expect(events).toContain("] refused")
				expect(events).not.toContain(TOKEN)
				expect(events).not.toContain(TOKEN.slice(-4))
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}, 30_000)
