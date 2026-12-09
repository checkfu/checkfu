import type { ExecOptions, ExecResult, SandboxExec } from "alchemy/Sandbox"
import { spawn } from "node:child_process"
import { resolve } from "node:path"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import type { SandboxPlatform } from "../../src/Sandbox/PlatformSandboxes.ts"

export class DockerFailed extends Data.TaggedError("DockerFailed")<{ readonly message: string }> {}

const docker = (args: ReadonlyArray<string>, stdin?: string | Uint8Array) =>
	Effect.callback<ExecResult, DockerFailed>((resume) => {
		const child = spawn("docker", args, {
			stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
		})
		const stdout: Array<Buffer> = []
		const stderr: Array<Buffer> = []
		child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk))
		child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk))
		child.on("error", (error) => resume(Effect.fail(new DockerFailed({ message: error.message }))))
		child.on("close", (code) =>
			resume(
				Effect.succeed({
					exitCode: code ?? 1,
					stdout: Buffer.concat(stdout).toString("utf8"),
					stderr: Buffer.concat(stderr).toString("utf8"),
				}),
			),
		)
		if (child.stdin !== null) {
			child.stdin.end(stdin)
		}
		return Effect.sync(() => void child.kill("SIGKILL"))
	})

type Docker = typeof docker

const checked = (args: ReadonlyArray<string>, run: Docker = docker) =>
	Effect.flatMap(run(args), (result) =>
		result.exitCode === 0
			? Effect.succeed(result.stdout.trim())
			: Effect.fail(new DockerFailed({ message: `docker ${args[0]}: ${result.stderr.trim()}` })),
	)

const LABEL = "checkfu.sandbox-platform=docker"
const runLabel = (owner: string) => `checkfu.sandbox-test-run=${owner}`

const missingContainer = (result: ExecResult): boolean =>
	/\bno such (?:container|object)\b/iu.test(result.stderr)

const removeContainer = (container: string, run: Docker) =>
	Effect.flatMap(run(["rm", "-f", container]), (result) =>
		result.exitCode === 0 || missingContainer(result)
			? Effect.void
			: Effect.fail(new DockerFailed({ message: `docker rm: ${result.stderr.trim()}` })),
	)

const handle = (container: string, run: Docker) =>
	({
		exec: (command, options: ExecOptions = {}) =>
			run(
				[
					"exec",
					...(options.stdin === undefined ? [] : ["-i"]),
					...(options.cwd === undefined ? [] : ["-w", options.cwd]),
					...Object.entries(options.env ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
					container,
					...(typeof command === "string" ? ["sh", "-c", command] : command),
				],
				options.stdin,
			),
	}) satisfies SandboxExec<DockerFailed>

export const dockerSandboxPlatform = (image: string, owner: string, run: Docker = docker) => {
	const name = (key: string) => `checkfu-sandbox-${owner}-${key}`
	return {
		open: (key) =>
			Effect.gen(function* () {
				const container = name(key)
				const running = yield* run(["inspect", "-f", "{{.State.Running}}", container])
				if (running.exitCode === 0) {
					if (running.stdout.trim() === "true") {
						return handle(container, run)
					}
					yield* removeContainer(container, run)
				} else if (!missingContainer(running)) {
					return yield* new DockerFailed({ message: `docker inspect: ${running.stderr.trim()}` })
				}
				yield* checked(
					[
						"run",
						"-d",
						"--name",
						container,
						"--label",
						LABEL,
						"--label",
						runLabel(owner),
						image,
						"sleep",
						"infinity",
					],
					run,
				)
				return handle(container, run)
			}),
		remove: (key) => removeContainer(name(key), run),
	} satisfies SandboxPlatform<DockerFailed>
}

export const buildImage = (context: string, dockerfile?: string) =>
	checked([
		"build",
		"-q",
		...(dockerfile === undefined ? [] : ["-f", resolve(context, dockerfile)]),
		context,
	])

export const removeContainers = (owner: string, run: Docker = docker) =>
	checked(
		[
			"ps",
			"-aq",
			"--no-trunc",
			"--filter",
			`label=${LABEL}`,
			"--filter",
			`label=${runLabel(owner)}`,
		],
		run,
	).pipe(
		Effect.flatMap((output) => {
			const ids = output === "" ? [] : output.split(/\s+/u)
			if (!ids.every((id) => /^[0-9a-f]{64}$/u.test(id))) {
				return Effect.fail(
					new DockerFailed({ message: "docker ps returned an invalid container ID." }),
				)
			}
			return Effect.forEach(ids, (id) => removeContainer(id, run).pipe(Effect.result))
		}),
		Effect.flatMap((removals) => {
			const failed = removals.find(Result.isFailure)
			return failed === undefined ? Effect.void : Effect.fail(failed.failure)
		}),
	)
