import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Redacted from "effect/Redacted"
import { MachineFailed } from "./Machines.ts"

export interface DockerWaiting {
	readonly log: (line: string) => Effect.Effect<void>
	/** How long a command may take before the runner says that it waits for it. */
	readonly notice: Duration.Duration
	/** How long a command may take in all, the pull of an image left out. */
	readonly limit: Duration.Duration
	/** How long a stopped command has to end by itself before it is killed. */
	readonly stop: Duration.Duration
}

export const DOCKER_WAITING: DockerWaiting = {
	log: () => Effect.void,
	notice: Duration.seconds(10),
	limit: Duration.minutes(2),
	stop: Duration.seconds(5),
}

const PULL_STARTED = /^Unable to find image '(.+)' locally/u
const PULL_ENDED = /^Status: (?:Downloaded newer image|Image is up to date)/u

const commandOf = (args: ReadonlyArray<string | Redacted.Redacted<string>>) => {
	const [command, sub] = args
	const name = args[args.indexOf("--name") + 1]
	return command === "network"
		? `docker network ${String(sub)}`
		: `docker ${String(command)}${command === "run" && typeof name === "string" ? ` of ${name}` : ""}`
}

/**
 * Runs one of the runner's own Docker commands, says so when Docker takes long, and gives up at
 * the limit. `docker run` pulls a missing image first, and says on stderr when that starts and
 * ends: a pull has no limit, since its time depends on the image and the connection.
 */
export const waitForDocker = <A, E>(
	{ log, notice, limit }: DockerWaiting,
	args: ReadonlyArray<string | Redacted.Redacted<string>>,
	run: (heard: (stderr: Uint8Array) => Effect.Effect<void>) => Effect.Effect<A, E>,
): Effect.Effect<A, E | MachineFailed> =>
	Effect.suspend(() => {
		const command = commandOf(args)
		const decoder = new TextDecoder()
		let pulling = false
		let pulled = false
		let line = ""
		const heard = (stderr: Uint8Array) =>
			Effect.gen(function* () {
				const lines = (line + decoder.decode(stderr, { stream: true })).split("\n")
				line = lines.pop() ?? ""
				for (const one of lines) {
					const image = PULL_STARTED.exec(one)?.[1]
					if (image !== undefined) {
						pulling = true
						yield* log(
							`Docker is pulling the image ${image} for ${command}. The runner waits for it.`,
						)
					} else if (PULL_ENDED.test(one)) {
						pulling = false
						pulled = true
					}
				}
			})
		const waiting = Effect.gen(function* () {
			yield* Effect.sleep(notice)
			if (!pulling) {
				yield* log(
					`Docker has not finished ${command} after ${Duration.format(notice)}. The runner gives up after ${Duration.format(limit)}.`,
				)
			}
			while (true) {
				pulled = false
				yield* Effect.sleep(limit)
				if (!pulling && !pulled) {
					return yield* new MachineFailed({
						message: `Docker did not finish ${command} within ${Duration.format(limit)}. Check that Docker answers on the runner's machine.${args[0] === "run" ? " If the image is still being downloaded, run `docker pull` first." : ""}`,
					})
				}
			}
		})
		return Effect.raceFirst(run(heard), waiting)
	})
