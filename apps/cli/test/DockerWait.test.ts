import * as NodeServices from "@effect/platform-node/NodeServices"
import type { RunnerWorkItem, RunnerWorkResult } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, vi } from "vitest"
import { dockerMachines } from "../src/SelfHosted/Docker.ts"
import { scopedEgressNetwork } from "../src/SelfHosted/EgressNetwork.ts"
import type { Machines } from "../src/SelfHosted/Machines.ts"
import { serve } from "../src/SelfHosted/Serve.ts"

/**
 * A docker whose containers are files. `docker run` of a name with a `stuck-` file makes the
 * container and never returns, also not on SIGTERM; `docker rm` of it fails. With a `conflict`
 * file, Docker holds a name that `docker inspect` does not show yet. With a `down` file, every
 * command fails with the text in it, as when Docker does not run; with a `lost` file, only `exec` does.
 */
const FAKE_DOCKER = `#!/bin/sh
cd "$(dirname "$0")" || exit 1
echo "$*" >> calls
[ -e down ] && echo "$(cat down)" >&2 && exit 1
for last; do :; done
case "$1" in
inspect)
	[ ! -e conflict ] && [ -e "made-$last" ] && echo true && exit 0
	echo "error: no such container: $last" >&2
	exit 1 ;;
run)
	name=$4
	[ -e conflict ] && echo "docker: Error response from daemon: Conflict. The container name is in use" >&2 && exit 125
	if [ -e pull ]; then
		echo "Unable to find image 'sandbox:test' locally" >&2
		sleep 3
		[ -e no-image ] && echo "docker: Error response from daemon: pull access denied for sandbox" >&2 && exit 125
		echo "Status: Downloaded newer image for sandbox:test" >&2
	fi
	touch "made-$name"
	if [ -e "stuck-$name" ]; then
		trap '' TERM
		while :; do sleep 0.1; done
	fi ;;
exec)
	[ -e lost ] && echo "$(cat lost)" >&2 && exit 1
	[ -e "made-$2" ] || { echo "Error response from daemon: No such container: $2" >&2; exit 1; } ;;
rm)
	[ -e "stuck-$last" ] && exit 1
	rm -f "made-$last" ;;
esac
exit 0
`

const seconds = Duration.seconds

describe("a Docker command that does not return", () => {
	let folder: string
	const logged: Array<string> = []
	const waiting = {
		log: (line: string) => Effect.sync(() => void logged.push(line)),
		notice: seconds(0.6),
		limit: seconds(1.2),
		stop: seconds(0.2),
	}
	const file = (name: string) => join(folder, name)
	const runs = (name: string) =>
		readFileSync(file("calls"), "utf8")
			.split("\n")
			.filter((call) => call.startsWith("run ") && call.includes(` ${name} `)).length

	beforeEach(() => {
		logged.length = 0
		folder = mkdtempSync(join(tmpdir(), "fake-docker-"))
		writeFileSync(file("docker"), FAKE_DOCKER)
		chmodSync(file("docker"), 0o755)
		vi.stubEnv("PATH", `${folder}${delimiter}${process.env["PATH"] ?? ""}`)
	})
	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(folder, { recursive: true, force: true })
	})

	const makeMachines = dockerMachines({
		image: "sandbox:test",
		environmentId: "env_1",
		runnerId: "r1",
		waiting,
	})

	const item = (id: string, session_id: string, op: RunnerWorkItem["op"]): RunnerWorkItem => ({
		id,
		session_id,
		op,
		argv: ["true"],
		cwd: null,
		env: {},
		stdin_base64: null,
		stdin_file: null,
	})

	/** Hands out each batch with its own lease, and runs until every item has its result or `until` ends. */
	const serving = (
		machines: Machines,
		batches: ReadonlyArray<ReadonlyArray<RunnerWorkItem>>,
		options: { readonly cancel?: string; readonly until?: Effect.Effect<void> } = {},
	) =>
		Effect.gen(function* () {
			const waitingBatches = [...batches]
			const results: Array<readonly [string, RunnerWorkResult]> = []
			const beats: Array<number> = []
			const done = yield* Deferred.make<void>()
			yield* serve({
				work: {
					lease: () => {
						const next = waitingBatches.shift()
						return next === undefined ? Effect.never : Effect.succeed(next)
					},
					heartbeat: (leased) =>
						Effect.sync(() => {
							beats.push(leased.length)
							return { cancel: leased.filter((id) => id === options.cancel), expired: [] }
						}),
					report: (id, result) =>
						Effect.suspend(() => {
							results.push([id, result])
							return results.length === batches.flat().length
								? Deferred.succeed(done, undefined)
								: Effect.void
						}),
					input: () => Effect.succeed(new Uint8Array()),
					output: () => Effect.succeed("file_unused"),
				},
				machines,
				capacity: 2,
				heartbeatEvery: "50 millis",
				retryAfter: "5 millis",
				stop: options.until ?? Effect.andThen(Deferred.await(done), Effect.sleep("50 millis")),
				log: waiting.log,
			})
			return { results, beats }
		})

	it.live("is named and given up when it is the runner's forwarder, which is then removed", () =>
		Effect.gen(function* () {
			const forwarder = "checkfu-runner-r1-env_1-egress"
			writeFileSync(file(`stuck-${forwarder}`), "")
			const failure = yield* scopedEgressNetwork({
				runnerId: "r1",
				environmentId: "env_1",
				image: "sandbox:test",
				proxyHost: "host.docker.internal",
				proxyPort: 1234,
				waiting,
			}).pipe(Effect.scoped, Effect.flip)
			expect(logged.join("\n")).toContain(`Docker has not finished docker run of ${forwarder}`)
			expect(failure.message).toContain(`Docker did not finish docker run of ${forwarder}`)
			expect(readFileSync(file("calls"), "utf8").trim().split("\n").at(-2)).toBe(
				`rm -f ${forwarder}`,
			)
		}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.live(
		"is named and given up when it is one session's machine, while the others' work goes on",
		() =>
			Effect.gen(function* () {
				const stuck = "checkfu-env_1-ses_a"
				writeFileSync(file(`stuck-${stuck}`), "")
				const machines = yield* makeMachines
				const { results } = yield* serving(machines, [
					[item("a", "ses_a", "start")],
					[item("b", "ses_b", "start")],
					[item("c", "ses_b", "exec")],
				])
				expect(results.map(([id]) => id)).toEqual(["b", "c", "a"])
				expect(results[2]?.[1]).toEqual({
					error: expect.stringMatching(
						new RegExp(
							`Docker did not finish docker run of ${stuck} .*run \`docker pull\` first`,
							"u",
						),
					),
				})
				expect(logged.join("\n")).toContain(`Docker has not finished docker run of ${stuck}`)
			}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.live("leaves a container that the next start replaces, and that start makes only one", () =>
		Effect.gen(function* () {
			const name = "checkfu-env_1-ses_a"
			writeFileSync(file(`stuck-${name}`), "")
			const machines = yield* makeMachines
			yield* Effect.flip(machines.start("ses_a"))
			expect(existsSync(file(`made-${name}`))).toBe(true)
			rmSync(file(`stuck-${name}`))
			yield* Effect.all([machines.start("ses_a"), machines.start("ses_a")], {
				concurrency: "unbounded",
			})
			expect(existsSync(file(`made-${name}`))).toBe(true)
			expect(runs(name)).toBe(2)
		}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.live(
		"leaves a container that is still replaced after a start that found its name in use",
		() =>
			Effect.gen(function* () {
				const name = "checkfu-env_1-ses_a"
				writeFileSync(file(`stuck-${name}`), "")
				const machines = yield* makeMachines
				yield* Effect.flip(machines.start("ses_a"))
				rmSync(file(`stuck-${name}`))
				writeFileSync(file("conflict"), "")
				expect((yield* machines.start("ses_a")).exitCode).toBe(125)
				rmSync(file("conflict"))
				expect((yield* machines.start("ses_a")).exitCode).toBe(0)
				expect(runs(name)).toBe(3)
			}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.live("is not given up while it pulls an image, which the runner names at once", () =>
		Effect.gen(function* () {
			writeFileSync(file("pull"), "")
			const machines = yield* makeMachines
			expect((yield* machines.start("ses_a")).exitCode).toBe(0)
			expect(logged).toEqual([
				expect.stringContaining(
					"Docker is pulling the image sandbox:test for docker run of checkfu-env_1-ses_a",
				),
			])
		}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.live("ends the runner with Docker's reason when the forwarder's image cannot be pulled", () =>
		Effect.gen(function* () {
			writeFileSync(file("pull"), "")
			writeFileSync(file("no-image"), "")
			const failure = yield* scopedEgressNetwork({
				runnerId: "r1",
				environmentId: "env_1",
				image: "sandbox:test",
				proxyHost: "host.docker.internal",
				proxyPort: 1234,
				waiting,
			}).pipe(Effect.scoped, Effect.flip)
			expect(logged.join("\n")).toContain("Docker is pulling the image sandbox:test")
			expect(failure.message).toContain("pull access denied for sandbox")
		}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.live.each([
		"Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
		"failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct",
		"error during connect: Get http://docker/v1.51/containers/x/json: EOF",
	])("is not the session command's own answer when Docker does not run: %s", (said) =>
		Effect.gen(function* () {
			writeFileSync(file("down"), said)
			const machines = yield* makeMachines
			const failure = yield* Effect.flip(
				machines.exec("ses_a", { argv: ["true"], cwd: null, env: {}, stdin: undefined }),
			)
			expect(failure.message).toBe(`Docker does not answer on the runner's machine: ${said}`)
		}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.live("says that a command may have run when Docker went away only while it ran", () =>
		Effect.gen(function* () {
			writeFileSync(file("lost"), "error during connect: EOF")
			const machines = yield* makeMachines
			yield* machines.start("ses_a")
			const ran = yield* machines.exec("ses_a", {
				argv: ["true"],
				cwd: null,
				env: {},
				stdin: undefined,
			})
			expect(ran.exitCode).toBe(1)
			expect(new TextDecoder().decode(ran.stderr)).toBe(
				"error during connect: EOF\n\nThe command may or may not have run.\n",
			)
		}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.live("says once when it is asked for a session whose container it never had", () =>
		Effect.gen(function* () {
			const machines = yield* makeMachines
			const command = { argv: ["true"], cwd: null, env: {}, stdin: undefined }
			yield* machines.start("ses_own")
			rmSync(file("made-checkfu-env_1-ses_own"))
			yield* Effect.flip(machines.exec("ses_own", command))
			expect(logged).toEqual([])
			yield* Effect.flip(machines.exec("ses_a", command))
			yield* Effect.flip(machines.exec("ses_b", command))
			expect(logged).toEqual([
				"This machine has no container for session ses_a. An earlier runner may have ended with it, or another machine runs a runner with the same name (r1): give each machine its own --runner-id.",
			])
		}).pipe(Effect.provide(NodeServices.layer)),
	)

	it.live("does not hold up the heartbeats of other work when Checkfu cancels it", () =>
		Effect.gen(function* () {
			const slow = Effect.never.pipe(Effect.onInterrupt(() => Effect.sleep("1 second")))
			const ran = { exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array() }
			const machines: Machines = {
				start: () => Effect.succeed(ran),
				exec: () => slow,
				remove: () => Effect.succeed(ran),
				removeAll: Effect.void,
			}
			const { beats } = yield* serving(
				machines,
				[[item("a", "ses_a", "exec"), item("b", "ses_b", "exec")]],
				{ cancel: "a", until: Effect.sleep("600 millis") },
			)
			expect(beats.length).toBeGreaterThan(4)
		}),
	)
})
