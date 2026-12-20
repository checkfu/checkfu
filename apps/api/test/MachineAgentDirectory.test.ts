import { execFileSync, spawn } from "node:child_process"
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
	MACHINE_ENTRYPOINT_SCRIPT,
	MACHINE_TOKEN_SCRIPT,
	WORKSPACE_AGENT_DIRECTORY,
} from "../src/Sandbox/CloudflareSandboxes.do.ts"

const owner = `${execFileSync("id", ["-un"], { encoding: "utf8" }).trim()}:${execFileSync("id", ["-gn"], { encoding: "utf8" }).trim()}`

const machine = () => {
	const root = mkdtempSync(join(tmpdir(), "checkfu-machine-"))
	const agent = join(root, "agent")
	// Stands for the runtime's tmpfs on /run: the image's own directory is not in it.
	const dir = join(root, "run", "checkfu-workspace-agent")
	mkdirSync(join(root, "run"))
	return {
		root,
		agent,
		dir,
		env: {
			...process.env,
			CHECKFU_AGENT_BIN: agent,
			CHECKFU_AGENT_DIR: dir,
			CHECKFU_AGENT_OWNER: owner,
		},
	}
}

const withAgent = (agent: string, body = "exit 0") => {
	writeFileSync(agent, `#!/bin/sh\n${body}\n`)
	chmodSync(agent, 0o755)
}

const storeToken = (env: NodeJS.ProcessEnv, token: string) =>
	execFileSync("sh", ["-c", MACHINE_TOKEN_SCRIPT], { env, input: token, stdio: "pipe" })

describe("the machine's agent directory", () => {
	it("is made by the machine's setup when the runtime's /run lacks it, and holds the token", () => {
		const { root, agent, dir, env } = machine()
		try {
			withAgent(agent)
			expect(existsSync(dir)).toBe(false)
			storeToken(env, "boot-1")
			expect(statSync(dir).mode & 0o777).toBe(0o700)
			expect(readFileSync(join(dir, "storage-token"), "utf8")).toBe("boot-1")
			expect(statSync(join(dir, "storage-token")).mode & 0o777).toBe(0o400)
			// Setting up again, as a machine woken from sleep does, replaces the token.
			storeToken(env, "boot-2")
			expect(readFileSync(join(dir, "storage-token"), "utf8")).toBe("boot-2")
			expect(statSync(dir).mode & 0o777).toBe(0o700)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("is left alone, and the token dropped, in an image without the agent", () => {
		const { root, dir, env } = machine()
		try {
			storeToken(env, "boot-1")
			expect(existsSync(dir)).toBe(false)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("fails the setup, and says why, when the agent is there and the directory cannot be made", () => {
		const { root, agent, env } = machine()
		try {
			withAgent(agent)
			// A file where the directory's parent should be.
			const blocked = join(root, "blocked")
			writeFileSync(blocked, "")
			let failure = ""
			try {
				storeToken(
					{ ...env, CHECKFU_AGENT_DIR: join(blocked, "checkfu-workspace-agent") },
					"boot-1",
				)
			} catch (error) {
				failure = String((error as { stderr?: Buffer }).stderr ?? error)
			}
			expect(failure).toContain("the workspace agent has no control directory")
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("is made by the entrypoint before the agent is first started", async () => {
		const { root, agent, dir, env } = machine()
		try {
			const bin = join(root, "bin")
			mkdirSync(bin)
			// Stands for setpriv, which drops privileges, and for a sleep that does not outlast the test.
			writeFileSync(
				join(bin, "setpriv"),
				'#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n',
			)
			writeFileSync(
				join(bin, "sleep"),
				'#!/bin/sh\n[ "$1" = infinity ] && exit 0\nexec /bin/sleep 0.05\n',
			)
			chmodSync(join(bin, "setpriv"), 0o755)
			chmodSync(join(bin, "sleep"), 0o755)
			const seen = join(root, "seen")
			withAgent(agent, `ls -ld "${dir}" | cut -c1-10 > "${seen}"`)
			const child = spawn("sh", ["-c", MACHINE_ENTRYPOINT_SCRIPT], {
				env: { ...env, PATH: `${bin}:${process.env.PATH ?? ""}` },
				stdio: "ignore",
				detached: true,
			})
			try {
				const written = () => existsSync(seen) && readFileSync(seen, "utf8").includes("\n")
				for (let waited = 0; waited < 5000 && !written(); waited += 50) {
					await new Promise<void>((done) => {
						setTimeout(() => done(), 50)
					})
				}
				expect(readFileSync(seen, "utf8").trim()).toBe("drwx------")
			} finally {
				if (child.pid !== undefined) {
					process.kill(-child.pid, "SIGKILL")
				}
			}
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("names the directory the image makes and the agent expects", () => {
		expect(WORKSPACE_AGENT_DIRECTORY).toBe("/run/checkfu-workspace-agent")
		const made = MACHINE_ENTRYPOINT_SCRIPT.indexOf("make_agent_dir ||")
		expect(made).toBeGreaterThan(0)
		expect(made).toBeLessThan(MACHINE_ENTRYPOINT_SCRIPT.indexOf("while :"))
	})
})
