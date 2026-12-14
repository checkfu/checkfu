import { spawn } from "node:child_process"
import { resolve } from "node:path"
import { sandboxContainerImage } from "@checkfu/pi/container-image"
import * as Effect from "effect/Effect"
import { SandboxError, sandboxCommand } from "../../src/Sandbox/Sandboxes.ts"
import type { Sandbox } from "../../src/Sandbox/Sandboxes.ts"
import { WRITE_FILE } from "../../src/Sandbox/WriteFile.ts"

const image = sandboxContainerImage()

/** Builds the image sessions' machines run. */
export const IMAGE_BUILD = [
	"build",
	"--quiet",
	"-f",
	resolve(image.context, image.dockerfile),
	image.context,
]

interface Ran {
	readonly exitCode: number
	readonly stdout: Buffer
	readonly stderr: Buffer
}

export const docker = (args: ReadonlyArray<string>, stdin?: Uint8Array): Promise<Ran> =>
	new Promise((done, failed) => {
		const child = spawn("docker", [...args], { stdio: ["pipe", "pipe", "pipe"] })
		const stdout: Array<Buffer> = []
		const stderr: Array<Buffer> = []
		child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
		child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
		child.on("error", failed)
		child.on("close", (code) => {
			done({ exitCode: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) })
		})
		child.stdin.end(stdin)
	})

export const containerSandbox = (container: string): Sandbox => {
	const read = (path: string) =>
		Effect.promise(
			async () => new Uint8Array((await docker(["exec", container, "cat", "--", path])).stdout),
		)
	return {
		incarnation: container,
		exec: (command, options = {}) =>
			Effect.promise(async () => {
				const stdin =
					options.stdin === undefined
						? undefined
						: typeof options.stdin === "string"
							? new TextEncoder().encode(options.stdin)
							: options.stdin
				const ran = await docker(
					[
						"exec",
						...(stdin === undefined ? [] : ["--interactive"]),
						...(options.cwd === undefined ? [] : ["--workdir", options.cwd]),
						...Object.entries(options.env ?? {}).flatMap(([name, value]) => [
							"--env",
							`${name}=${value}`,
						]),
						container,
						...sandboxCommand(command, options),
					],
					stdin,
				)
				return {
					exitCode: ran.exitCode,
					stdout: ran.stdout.toString("utf8"),
					stderr: ran.stderr.toString("utf8"),
				}
			}),
		readFile: read,
		readTextFile: (path) => Effect.map(read(path), (bytes) => new TextDecoder().decode(bytes)),
		writeFile: (path, content) =>
			Effect.flatMap(
				Effect.promise(() =>
					docker(
						["exec", "--interactive", container, "sh", "-c", WRITE_FILE, "sh", path],
						typeof content === "string" ? new TextEncoder().encode(content) : content,
					),
				),
				(written) =>
					written.exitCode === 0
						? Effect.void
						: Effect.fail(new SandboxError({ message: written.stderr.toString("utf8").trim() })),
			),
	}
}
