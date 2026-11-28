import type { ExecOptions, ExecResult, SandboxExec } from "alchemy/Sandbox"
import { spawn } from "node:child_process"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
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

const checked = (args: ReadonlyArray<string>) =>
	Effect.flatMap(docker(args), (result) =>
		result.exitCode === 0
			? Effect.succeed(result.stdout.trim())
			: Effect.fail(new DockerFailed({ message: `docker ${args[0]}: ${result.stderr.trim()}` })),
	)

export const LABEL = "checkfu.sandbox-platform=docker"

const name = (key: string) => `checkfu-sandbox-${key}`

const handle = (container: string): SandboxExec<DockerFailed> => ({
	exec: (command, options: ExecOptions = {}) =>
		docker(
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
})

export const dockerSandboxPlatform = (image: string): SandboxPlatform<DockerFailed> => ({
	open: (key) =>
		Effect.gen(function* () {
			const running = yield* docker(["inspect", "-f", "{{.State.Running}}", name(key)])
			if (running.exitCode === 0 && running.stdout.trim() === "true") {
				return handle(name(key))
			}
			yield* docker(["rm", "-f", name(key)])
			yield* checked([
				"run",
				"-d",
				"--name",
				name(key),
				"--label",
				LABEL,
				image,
				"sleep",
				"infinity",
			])
			return handle(name(key))
		}),
	remove: (key) => docker(["rm", "-f", name(key)]),
})

export const buildImage = (context: string) => checked(["build", "-q", context])

export const removeContainers = checked(["ps", "-aq", "--filter", `label=${LABEL}`]).pipe(
	Effect.flatMap((ids) => (ids === "" ? Effect.void : checked(["rm", "-f", ...ids.split(/\s+/u)]))),
)
