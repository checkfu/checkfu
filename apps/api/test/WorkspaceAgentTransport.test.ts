import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import type { ExecResult, Sandbox, SandboxExecOptions } from "../src/Sandbox/Sandboxes.ts"
import {
	WORKSPACE_AGENT_SOCKET_PATH,
	makeWorkspaceAgentClient,
	sandboxAgentTransport,
} from "../src/Workspace/WorkspaceAgentBridge.ts"

const machine = (answer: ExecResult) => {
	const ran: Array<{
		readonly argv: ReadonlyArray<string>
		readonly options?: SandboxExecOptions
	}> = []
	const sandbox: Sandbox = {
		incarnation: "1",
		exec: (command, options) =>
			Effect.sync(() => {
				ran.push({
					argv: typeof command === "string" ? [command] : command,
					...(options === undefined ? {} : { options }),
				})
				return answer
			}),
		readFile: () => Effect.succeed(new Uint8Array()),
		readTextFile: () => Effect.succeed(""),
		writeFile: () => Effect.void,
	}
	return { sandbox, ran }
}

describe("sandboxAgentTransport", () => {
	it("asks the agent's socket as root with the body on stdin and reads the status line", async () => {
		const { sandbox, ran } = machine({
			exitCode: 0,
			stdout: '{"saved":false}\n200',
			stderr: "",
		})
		const saved = await makeWorkspaceAgentClient(sandboxAgentTransport(sandbox)).saveDepCache({
			targetDir: "/workspace",
		})
		expect(saved).toEqual({ saved: false })
		expect(ran[0]?.argv).toContain(WORKSPACE_AGENT_SOCKET_PATH)
		expect(ran[0]?.argv.at(-1)).toBe("http://agent/dep-cache/save")
		expect(ran[0]?.options?.user).toBeUndefined()
		expect(ran[0]?.options?.stdin).toBe('{"target_dir":"/workspace"}')
	})

	it("reports an agent error status and a machine that could not reach the agent", async () => {
		await expect(
			makeWorkspaceAgentClient(
				sandboxAgentTransport(machine({ exitCode: 0, stdout: "refused\n502", stderr: "" }).sandbox),
			).commit(),
		).rejects.toThrow("(502): refused")
		await expect(
			makeWorkspaceAgentClient(
				sandboxAgentTransport(
					machine({ exitCode: 7, stdout: "", stderr: "Couldn't connect" }).sandbox,
				),
			).health(),
		).rejects.toThrow("Couldn't connect")
	})
})
