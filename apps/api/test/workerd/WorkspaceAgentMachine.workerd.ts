import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import type { Server } from "node:http"
import { randomBytes, randomUUID } from "node:crypto"
import { sandboxContainerImage } from "@checkfu/pi/container-image"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { makeRepoStore } from "../../src/Repo/RepoStore.ts"
import type { RepoStore } from "../../src/Repo/RepoStore.ts"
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
const startEgress = (token: string, repo: RepoStore) => {
	const proxy = makeWorkspaceStorageProxy({
		resolveScope: () => ({
			tenantId: "ten_machine",
			sessionId: "sess_machine",
			lineageId: "lin_machine",
			refName: "refs/heads/main",
		}),
		resolveRepo: () => makeRepoStoragePortFromStore(repo),
		depCache: { get: () => Promise.resolve(null), putSession: () => Promise.resolve() },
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
	const repo = makeRepoStore(repoSql.sql, {
		put: (key, bytes) => {
			blobs.set(key, new Uint8Array(bytes))
			return Promise.resolve()
		},
		get: (key) => Promise.resolve(blobs.get(key) ?? null),
		deleteMany: (keys) => {
			for (const key of keys) {
				blobs.delete(key)
			}
			return Promise.resolve()
		},
	})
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
		egress = startEgress(token, repo)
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

	it("lets the workspace agent hydrate and commit through the storage proxy", async () => {
		// The host reaches the agent the way the workspace does: a root command in the machine.
		const machine: Sandbox = {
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
		}
		const agent = makeWorkspaceAgentClient(sandboxAgentTransport(machine))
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
