import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import type { Server } from "node:http"
import { randomBytes, randomUUID } from "node:crypto"
import { sandboxContainerImage } from "@checkfu/pi/container-image"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { makeMemoryR2 } from "../../src/Repo/RepoClientMemory.ts"
import { makeRepoStore } from "../../src/Repo/RepoStore.ts"
import type { RepoR2Port, RepoStore } from "../../src/Repo/RepoStore.ts"
import {
	MACHINE_ENTRYPOINT_SCRIPT,
	MACHINE_TOKEN_PATH,
	MACHINE_TOKEN_SCRIPT,
	WORKSPACE_AGENT_BINARY,
} from "../../src/Sandbox/CloudflareSandboxes.do.ts"
import { sandboxCommand } from "../../src/Sandbox/Sandboxes.ts"
import type { Sandbox } from "../../src/Sandbox/Sandboxes.ts"
import { WORKSPACE_STORAGE_ORIGIN } from "../../src/Workspace/MachineEgress.ts"
import {
	WORKSPACE_AGENT_SOCKET_PATH,
	makeWorkspaceAgentClient,
	sandboxAgentTransport,
} from "../../src/Workspace/WorkspaceAgentBridge.ts"
import { RUNNING_PROCESSES_SCRIPT } from "../../src/Workspace/ProcessTools.ts"
import { handOver, makeWorkspaceMachine } from "../../src/Workspace/WorkspaceMachine.ts"
import {
	makeRepoStoragePortFromStore,
	makeWorkspaceStorageProxy,
	requireMachineToken,
} from "../../src/Workspace/WorkspaceStorageProxy.ts"
import { makeTestDoSql } from "../helpers/DoSqlite.ts"
import { buildImage } from "./DockerSandboxPlatform.ts"
import { waitForDocker } from "./WorkerdStack.ts"

interface Ran {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
}

const docker = (args: ReadonlyArray<string>, stdin?: string): Promise<Ran> =>
	new Promise((done, failed) => {
		const child = spawn("docker", [...args], { stdio: ["pipe", "pipe", "pipe"] })
		let stdout = ""
		let stderr = ""
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8")
		})
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8")
		})
		child.on("error", failed)
		child.on("close", (code) => done({ exitCode: code ?? 1, stdout, stderr }))
		child.stdin.end(stdin)
	})

const unexpected = (): never => {
	throw new Error("The running container must be reused.")
}

const until = async (check: () => Promise<boolean>, what: string) => {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (await check()) {
			return
		}
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 200)
		})
	}
	throw new Error(`Timed out waiting for ${what}.`)
}

// The machine's outbound HTTP reaches this server the way Cloudflare's interception reaches the
// egress Worker: the request names the storage origin, and the egress holds the boot token.
const startEgress = (token: string, repo: RepoStore, readObject: RepoR2Port["get"]) => {
	const proxy = makeWorkspaceStorageProxy({
		resolveScope: () => ({
			tenantId: "ten_machine",
			sessionId: "sess_machine",
			lineageId: "lin_machine",
			refName: "refs/heads/main",
		}),
		resolveRepo: () => makeRepoStoragePortFromStore(repo, readObject),
		depCache: { get: () => Promise.resolve(null), putSession: () => Promise.resolve(0) },
	})
	return createServer((req, res) => {
		void (async () => {
			const chunks: Array<Uint8Array> = []
			for await (const chunk of req as AsyncIterable<Uint8Array>) {
				chunks.push(chunk)
			}
			const headers = new Headers()
			for (const [key, value] of Object.entries(req.headers)) {
				if (typeof value === "string") {
					headers.set(key, value)
				}
			}
			const url = new URL(req.url ?? "/", WORKSPACE_STORAGE_ORIGIN)
			const response =
				url.origin === WORKSPACE_STORAGE_ORIGIN
					? await (async () => {
							const checked = requireMachineToken(
								new Request(url, {
									method: req.method ?? "GET",
									headers,
									...(req.method === "GET" || req.method === "HEAD"
										? {}
										: { body: Buffer.concat(chunks) }),
								}),
								token,
							)
							return "refused" in checked ? checked.refused : proxy(checked.admitted)
						})()
					: new Response("not intercepted", { status: 502 })
			res.writeHead(response.status, Object.fromEntries(response.headers))
			res.end(Buffer.from(await response.arrayBuffer()))
		})()
	})
}

describe("the sandbox machine runs its workspace agent behind a per-boot storage token", () => {
	const owner = `checkfu-workspace-agent-${randomUUID()}`
	const token = randomBytes(32).toString("hex")
	const repoSql = makeTestDoSql()
	const blobs = new Map<string, Uint8Array>()
	const r2 = makeMemoryR2(blobs)
	const repo = makeRepoStore(repoSql.sql, r2)
	let egress: Server | undefined
	let container = ""

	const exec = (
		command: string,
		options: { readonly user?: string; readonly stdin?: string } = {},
	) =>
		docker(
			[
				"exec",
				...(options.stdin === undefined ? [] : ["--interactive"]),
				container,
				...sandboxCommand(command, options.user === undefined ? {} : { user: options.user }),
			],
			options.stdin,
		)

	const askAgent = (method: string, path: string, body?: unknown) =>
		exec(
			[
				"curl --silent --show-error --fail-with-body",
				`--unix-socket ${WORKSPACE_AGENT_SOCKET_PATH}`,
				`-X ${method}`,
				...(body === undefined
					? []
					: [`-H 'content-type: application/json' -d '${JSON.stringify(body)}'`]),
				`http://agent${path}`,
			].join(" "),
		)

	beforeAll(async () => {
		await waitForDocker()
		repo.ensureLineage("ten_machine", "lin_machine")
		await repo.applyFileChanges({
			refName: "refs/heads/main",
			author: "seed",
			message: "seed",
			writes: [{ path: "seeded.txt", bytes: new TextEncoder().encode("seeded\n") }],
		})
		const { context, dockerfile } = sandboxContainerImage()
		const image = await Effect.runPromise(buildImage(context, dockerfile))
		egress = startEgress(token, repo, r2.get)
		egress.listen(0, "0.0.0.0")
		await once(egress, "listening")
		const address = egress.address()
		if (address === null || typeof address === "string") {
			throw new Error("The egress has no TCP address.")
		}
		const proxy = `http://host.docker.internal:${String(address.port)}`
		const started = await docker([
			"run",
			"--detach",
			"--rm",
			"--label",
			owner,
			"--add-host",
			"host.docker.internal:host-gateway",
			// The runtime mounts its own tmpfs on /run, over the directories the image made there.
			"--tmpfs",
			"/run",
			...["http_proxy", "HTTP_PROXY"].flatMap((name) => ["--env", `${name}=${proxy}`]),
			"--entrypoint",
			"sh",
			image,
			"-c",
			MACHINE_ENTRYPOINT_SCRIPT,
		])
		if (started.exitCode !== 0) {
			throw new Error(`The machine did not start: ${started.stderr}`)
		}
		container = started.stdout.trim()
		const handed = await exec(MACHINE_TOKEN_SCRIPT, { stdin: token })
		if (handed.exitCode !== 0) {
			throw new Error(`The machine token was not written: ${handed.stderr}`)
		}
		await until(
			async () => (await askAgent("GET", "/health")).exitCode === 0,
			"the workspace agent to listen",
		)
	}, 600_000)

	afterAll(async () => {
		if (container !== "") {
			await docker(["rm", "--force", container])
		}
		egress?.close()
	}, 60_000)

	it("keeps the token from agent commands and refuses their storage requests", async () => {
		const health = JSON.parse((await askAgent("GET", "/health")).stdout) as { readonly uid: number }
		expect(health.uid).toBe(1002)
		const stat = await exec(`stat -c '%a %u:%g' ${MACHINE_TOKEN_PATH}`)
		expect(stat.stdout.trim()).toBe("400 1002:1002")

		const read = await exec(`cat ${MACHINE_TOKEN_PATH}`, { user: "agent" })
		expect(read.exitCode).not.toBe(0)
		expect(read.stdout).not.toContain(token)
		const socket = await exec(
			`curl --silent --unix-socket ${WORKSPACE_AGENT_SOCKET_PATH} http://agent/health`,
			{ user: "agent" },
		)
		expect(socket.exitCode).not.toBe(0)
		for (const header of ["", `-H 'authorization: Bearer ${"0".repeat(64)}'`]) {
			for (const path of ["/repo/tree", "/dep-cache/session"]) {
				const direct = await exec(
					`curl --silent --output /dev/null --write-out '%{http_code}' ${header} ${WORKSPACE_STORAGE_ORIGIN}${path}`,
					{ user: "agent" },
				)
				expect(direct.stdout, `${header} ${path}`).toBe("401")
			}
		}
	}, 120_000)

	// The host reaches the agent the way the workspace does: a root command in the machine.
	const machine = (): Sandbox => ({
		incarnation: container,
		exec: (command, options = {}) =>
			Effect.promise(() =>
				docker(
					[
						"exec",
						...(options.stdin === undefined ? [] : ["--interactive"]),
						container,
						...sandboxCommand(command, options),
					],
					typeof options.stdin === "string" ? options.stdin : undefined,
				),
			),
		readFile: () => Effect.die(new Error("not used")),
		readTextFile: () => Effect.die(new Error("not used")),
		writeFile: () => Effect.die(new Error("not used")),
	})

	it("lets the workspace agent hydrate and commit through the storage proxy", async () => {
		const agent = makeWorkspaceAgentClient(sandboxAgentTransport(machine()))
		const hydrated = await agent.hydrate({ ref: "refs/heads/main" })
		expect(hydrated.total_files).toBe(1)
		expect((await exec("cat /workspace/seeded.txt", { user: "agent" })).stdout).toBe("seeded\n")

		const wrote = await exec(String.raw`printf 'from the agent\n' > /workspace/made.txt`, {
			user: "agent",
		})
		expect(wrote.exitCode, wrote.stderr).toBe(0)
		const committed = await agent.commit({ ref: "refs/heads/main", message: "machine commit" })
		expect(committed.changed_files).toBe(1)
		const paths = repo.entriesOfRef("refs/heads/main").map((entry) => entry.path)
		expect(paths.toSorted()).toEqual(["made.txt", "seeded.txt"])
	}, 120_000)

	it("restores a committed workspace with its modes, links and empty directories", async () => {
		const agent = makeWorkspaceAgentClient(sandboxAgentTransport(machine()))
		// The machine hands what the agent hydrated in the last test to the agent's user, too.
		await handOver(machine(), ["/workspace"])
		const made = await exec(
			[
				"set -e",
				"cd /workspace",
				"mkdir -p bin config empty nested/empty/deep locked pkg/node_modules/dep",
				String.raw`printf '#!/bin/sh\necho run\n' > bin/run.sh && chmod 0755 bin/run.sh`,
				String.raw`printf 'shared\n' > bin/shared.sh && chmod 0775 bin/shared.sh`,
				String.raw`printf '{}\n' > config/readonly.json && chmod 0444 config/readonly.json`,
				String.raw`printf 'key\n' > config/private.txt && chmod 0640 config/private.txt`,
				String.raw`printf 'inside\n' > locked/inside.txt && chmod 0750 locked`,
				"ln -s seeded.txt seeded-link && ln -s ../config/private.txt bin/key-link",
				"ln -s /etc/hostname outside-link && ln -s does/not/exist dangling",
				String.raw`printf 'dep\n' > pkg/node_modules/dep/index.js`,
			].join("\n"),
			{ user: "agent" },
		)
		expect(made.exitCode, made.stderr).toBe(0)
		const listing = String.raw`cd /workspace && find . -path ./pkg/node_modules -prune -o -mindepth 1 -printf '%y %m %u:%g %p %l\n' | sort && find . -path ./pkg/node_modules -prune -o -type f -print0 | sort -z | xargs -0 sha256sum`
		const before = await exec(listing)
		expect(before.exitCode, before.stderr).toBe(0)
		await agent.commit({ ref: "refs/heads/main", message: "machine commit" })
		const kinds = new Map(
			repo.entriesOfRef("refs/heads/main").map((entry) => [entry.path, entry.mode]),
		)
		expect(kinds.get("seeded-link")).toBe(0o12_0000)
		expect(kinds.get("nested/empty/deep")).toBe(0o4_0755)
		expect(kinds.get("locked")).toBe(0o4_0750)
		expect(kinds.get("config/private.txt")).toBe(0o10_0640)

		// A new machine has an empty workspace: the agent hydrates it, and the host hands it over.
		expect((await exec("find /workspace -mindepth 1 -delete")).exitCode).toBe(0)
		await agent.hydrate({ ref: "refs/heads/main" })
		await handOver(machine(), ["/workspace"])
		const after = await exec(listing)
		expect(after.stdout).toBe(before.stdout)
		expect(after.stdout).toContain("l 777 agent:agent ./outside-link /etc/hostname")
		const edit = await exec(
			String.raw`printf 'edited\n' > /workspace/bin/run.sh && chmod 0744 /workspace/bin/run.sh`,
			{
				user: "agent",
			},
		)
		expect(edit.exitCode, edit.stderr).toBe(0)
	}, 120_000)

	it("restores a git repository inside the workspace whole", async () => {
		const agent = makeWorkspaceAgentClient(sandboxAgentTransport(machine()))
		const made = await exec(
			[
				"set -e",
				"git init -q -b main /workspace/repo",
				"cd /workspace/repo",
				String.raw`printf 'one\n' > one.txt && git add one.txt`,
				"git -c user.name=agent -c user.email=agent@example.com commit -q -m one",
				"git tag v1 && git gc -q",
				String.raw`printf 'two\n' > two.txt && git add two.txt`,
				"git -c user.name=agent -c user.email=agent@example.com commit -q -m two",
				String.raw`printf 'unstaged\n' >> one.txt`,
			].join("\n"),
			{ user: "agent" },
		)
		expect(made.exitCode, made.stderr).toBe(0)
		const state = String.raw`cd /workspace/repo && git status --porcelain && git log --format='%H %s' && git tag && git fsck --strict 2>&1 && find .git -printf '%y %m %p %l\n' | grep -v ' .git/index$' | sort`
		const before = await exec(state, { user: "agent" })
		expect(before.exitCode, before.stderr).toBe(0)
		await agent.commit({ ref: "refs/heads/main", message: "machine commit" })
		const saved = repo.entriesOfRef("refs/heads/main").map((entry) => entry.path)
		expect(saved).toContain("repo/.git/HEAD")
		expect(saved).toContain("repo/.git/refs/tags")

		expect((await exec("find /workspace -mindepth 1 -delete")).exitCode).toBe(0)
		await agent.hydrate({ ref: "refs/heads/main" })
		await handOver(machine(), ["/workspace"])
		const after = await exec(state, { user: "agent" })
		expect(after.exitCode, after.stderr).toBe(0)
		expect(after.stdout).toBe(before.stdout)
		expect(after.stdout).toContain(" M one.txt")
	}, 120_000)

	it("restores the session's outputs with the workspace from one commit", async () => {
		const agent = makeWorkspaceAgentClient(sandboxAgentTransport(machine()))
		const roots = ["/workspace", "/mnt/session/outputs"]
		const made = await exec(
			[
				"set -e",
				"cd /mnt/session/outputs",
				"mkdir -p charts empty",
				String.raw`printf '# report\n' > report.md && chmod 0640 report.md`,
				"printf 'png' > charts/a.png",
				"ln -s report.md latest.md",
			].join("\n"),
			{ user: "agent" },
		)
		expect(made.exitCode, made.stderr).toBe(0)
		const listing = String.raw`cd / && find workspace mnt/session/outputs -path workspace/pkg/node_modules -prune -o -printf '%y %m %u:%g %p %l\n' | sort && find workspace mnt/session/outputs -path workspace/pkg/node_modules -prune -o -type f -print0 | sort -z | xargs -0 sha256sum`
		const before = await exec(listing)
		expect(before.exitCode, before.stderr).toBe(0)
		await agent.commit({ ref: "refs/heads/main", roots, message: "machine commit" })
		const saved = new Map(
			repo.entriesOfRef("refs/heads/main").map((entry) => [entry.path, entry.mode]),
		)
		expect(saved.get("mnt/session/outputs")).toBe(0o4_0755)
		expect(saved.get("mnt/session/outputs/latest.md")).toBe(0o12_0000)
		expect(saved.get("workspace/repo/.git/HEAD")).toBe(0o10_0644)

		const wiped = await exec("find /workspace /mnt/session/outputs -mindepth 1 -delete")
		expect(wiped.exitCode, wiped.stderr).toBe(0)
		await agent.hydrate({ ref: "refs/heads/main", roots })
		await handOver(machine(), roots)
		const after = await exec(listing)
		expect(after.stdout).toBe(before.stdout)
		expect(after.stdout).toContain("f 640 agent:agent mnt/session/outputs/report.md")
	}, 120_000)

	it("holds the same container through workspace reconstruction while a foreground command runs", async () => {
		const kept = new Map<string, unknown>([
			["machine", { phase: "awake", incarnation: container, notice: false }],
		])
		const workspace = () =>
			makeWorkspaceMachine({
				key: "workspace",
				store: {
					get: <A>(key: string) => kept.get(key) as A | undefined,
					put: (key, value) => {
						kept.set(key, value)
					},
					delete: (key) => {
						kept.delete(key)
					},
				},
				disk: { headCommitId: unexpected, read: unexpected, replace: unexpected },
				stored: {
					readdir: unexpected,
					lstat: unexpected,
					readlink: unexpected,
					readFile: unexpected,
				},
				sandboxes: { open: () => Effect.succeed(machine()), remove: unexpected },
				settled: unexpected,
				touched: () => {},
				directory: "/workspace",
			})
		const job = workspace().command(
			[
				"bash",
				"-c",
				"touch /tmp/started; until [ -e /tmp/release ]; do sleep 0.1; done; echo complete >>/workspace/foreground.txt",
			],
			{ cwd: "/workspace", seconds: 60 },
			undefined,
		)
		try {
			await until(
				async () => (await exec("test -e /tmp/started")).exitCode === 0,
				"the foreground command to start",
			)
			const processes = await exec(RUNNING_PROCESSES_SCRIPT, { user: "agent" })
			expect(processes.exitCode).toBe(0)
			expect(processes.stdout.trim()).toBe("0")
			expect(await workspace().shouldStayAwake()).toBe(true)
		} finally {
			await exec("touch /tmp/release")
		}
		expect((await job).isError).toBe(false)
		expect(await workspace().shouldStayAwake()).toBe(false)
		const agent = makeWorkspaceAgentClient(sandboxAgentTransport(machine()))
		await agent.commit({
			ref: "refs/heads/main",
			roots: ["/workspace", "/mnt/session/outputs"],
			message: "foreground completion",
		})
		const file = await repo.readFileAtRef("refs/heads/main", "workspace/foreground.txt")
		expect(new TextDecoder().decode(file?.bytes)).toBe("complete\n")
	}, 120_000)

	it("restarts the workspace agent when it exits", async () => {
		const agentPid = async () =>
			(
				await exec(
					`for p in /proc/[0-9]*; do [ "$(stat -c %u "$p")" = 1002 ] && [ "$(tr '\\0' '\\n' < "$p/cmdline" | head -n 1)" = ${WORKSPACE_AGENT_BINARY} ] && echo "\${p#/proc/}"; done; true`,
				)
			).stdout.trim()
		const before = await agentPid()
		expect(before).not.toBe("")
		expect((await exec(`kill ${before}`)).exitCode).toBe(0)
		await until(async () => {
			const after = await agentPid()
			return after !== "" && after !== before && (await askAgent("GET", "/health")).exitCode === 0
		}, "the workspace agent to restart")
	}, 120_000)
})
