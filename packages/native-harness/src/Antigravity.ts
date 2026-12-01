import * as Schema from "effect/Schema"
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { runManagedStep } from "./ManagedStep.ts"
import { antigravityToolAliases } from "./Protocol.ts"

const maxResponseBytes = 1024 * 1024
const script = fileURLToPath(new URL("./antigravity.py", import.meta.url))
const decode = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
)

interface AntigravityInput {
	readonly model: string
	readonly model_url: string
	readonly state_directory: string
	readonly instructions: string
	readonly prompt: string
	readonly mcp_url: string
	readonly mcp_token: string
}

const runSdk = async (
	python: string,
	home: string,
	cwd: string,
	input: AntigravityInput,
	signal: AbortSignal,
) => {
	signal.throwIfAborted()
	const child = spawn(python, [script], {
		cwd,
		env: { HOME: home, PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" },
		detached: true,
		stdio: ["pipe", "pipe", "ignore"],
	})
	const exited = new Promise<number | null>((resolve, reject) => {
		child.once("close", resolve)
		child.once("error", reject)
	})
	void exited.catch(() => undefined)
	const kill = (termination: NodeJS.Signals) => {
		if (child.pid !== undefined) {
			try {
				process.kill(-child.pid, termination)
			} catch {
				// A stopped engine may have already released its process group.
			}
		}
	}
	let forceStop: ReturnType<typeof setTimeout> | undefined
	const stop = () => {
		kill("SIGTERM")
		forceStop ??= setTimeout(() => kill("SIGKILL"), 1000)
	}
	signal.addEventListener("abort", stop, { once: true })
	child.stdin.on("error", () => {})
	try {
		signal.throwIfAborted()
		child.stdin.end(JSON.stringify(input))
		const chunks: Array<Buffer> = []
		let bytes = 0
		for await (const chunk of child.stdout) {
			if (!Buffer.isBuffer(chunk)) {
				throw new Error("Antigravity returned an invalid response.")
			}
			bytes += chunk.length
			if (bytes > maxResponseBytes) {
				throw new Error("Antigravity returned an oversized response.")
			}
			chunks.push(chunk)
		}
		const exitCode = await exited
		signal.throwIfAborted()
		if (exitCode !== 0) {
			throw new Error("Antigravity could not complete the Checkfu step.")
		}
		return decode(Buffer.concat(chunks, bytes).toString("utf8")).text
	} finally {
		signal.removeEventListener("abort", stop)
		stop()
		await exited.catch(() => undefined)
		clearTimeout(forceStop)
	}
}

export const runAntigravityStep = async (
	step: Parameters<typeof runManagedStep>[0] & {
		readonly python: string
		readonly model: string
		readonly modelUrl: URL
	},
	signal: AbortSignal,
) => {
	const home = await mkdtemp(join(tmpdir(), "checkfu-antigravity-"))
	try {
		const cwd = join(home, "workspace")
		await mkdir(cwd)
		return await runManagedStep(
			step,
			signal,
			({ instructions, prompt, mcp, signal }) =>
				runSdk(
					step.python,
					home,
					cwd,
					{
						model: step.model,
						model_url: step.modelUrl.href,
						state_directory: join(home, "state"),
						instructions: [
							instructions,
							"Use Checkfu's MCP tools for all workspace operations.",
							"The supplied completed tool calls are authoritative. Continue the task using those results.",
						]
							.filter(Boolean)
							.join("\n\n"),
						prompt,
						mcp_url: mcp.url,
						mcp_token: mcp.token,
					},
					signal,
				),
			antigravityToolAliases(step.tools),
		)
	} finally {
		await rm(home, { recursive: true, force: true })
	}
}
