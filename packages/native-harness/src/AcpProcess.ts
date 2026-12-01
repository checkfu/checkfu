import { ndJsonStream } from "@agentclientprotocol/sdk"
import type { ClientApp, ClientContext } from "@agentclientprotocol/sdk"
import { spawn } from "node:child_process"
import { Writable } from "node:stream"

const MAX_ACP_MESSAGE_BYTES = 4 * 1024 * 1024
const PROCESS_STOP_TIMEOUT_MS = 1000

interface ProcessOptions {
	readonly executable: string
	readonly args: ReadonlyArray<string>
	readonly cwd: string
	readonly env: NodeJS.ProcessEnv
	readonly signal: AbortSignal
}

export const runAcpProcess = async <A>(
	options: ProcessOptions,
	app: ClientApp,
	run: (agent: ClientContext) => Promise<A>,
): Promise<A> => {
	const { executable, args, cwd, env, signal } = options
	signal.throwIfAborted()
	const child = spawn(executable, args, {
		cwd,
		env,
		detached: true,
		stdio: ["pipe", "pipe", "ignore"],
	})
	const exited = new Promise<void>((resolve) => {
		child.once("close", () => resolve())
	})
	const read = async function* () {
		for await (const chunk of child.stdout) {
			if (!Buffer.isBuffer(chunk)) {
				throw new Error("The ACP engine returned a non-binary stream.")
			}
			yield Uint8Array.from(chunk)
		}
	}
	const stream = ndJsonStream(Writable.toWeb(child.stdin), ReadableStream.from(read()), {
		maxMessageBytes: MAX_ACP_MESSAGE_BYTES,
	})
	const connection = app.connect(stream)
	const abort = () => connection.close(signal.reason)
	const kill = (termination: NodeJS.Signals) => {
		if (child.pid !== undefined) {
			try {
				process.kill(-child.pid, termination)
			} catch {
				// The process group may already have exited.
			}
		}
	}
	const onError = () => connection.close(new Error("Could not start the ACP engine."))
	child.once("error", onError)
	signal.addEventListener("abort", abort, { once: true })
	try {
		signal.throwIfAborted()
		return await run(connection.agent)
	} finally {
		signal.removeEventListener("abort", abort)
		connection.close()
		kill("SIGTERM")
		const forceStop = setTimeout(() => kill("SIGKILL"), PROCESS_STOP_TIMEOUT_MS)
		try {
			await exited
		} finally {
			kill("SIGKILL")
			clearTimeout(forceStop)
			child.removeListener("error", onError)
		}
	}
}
