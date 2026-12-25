import { spawnSync } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sandboxContainerImage } from "@checkfu/pi/container-image"
import * as Effect from "effect/Effect"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { installCodingClients } from "./CodingClients.ts"
import { buildImage } from "./DockerSandboxPlatform.ts"
import type { FakeOpenAIAction, FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers, startPiSessionStack } from "./PiSessionStack.ts"
import { sleep, TEST_GITHUB_TOKEN, userMessage, waitForDocker } from "./WorkerdStack.ts"
import type { FakeGitHubServer } from "./FakeGitHubServer.ts"

const PREBUILT_SANDBOX_IMAGE = "checkfu-machines/sandbox:prebuilt"
const RUNNER_ID = `workerd-self-hosted-${randomUUID()}`

const OWN_IMAGE = `checkfu-self-hosted:${RUNNER_ID}`

const resolveUnifiedSandboxImage = async (): Promise<string> => {
	const inspected = spawnSync("docker", ["image", "inspect", PREBUILT_SANDBOX_IMAGE], {
		stdio: "ignore",
	})
	if (inspected.status === 0) {
		return PREBUILT_SANDBOX_IMAGE
	}
	const { context, dockerfile } = sandboxContainerImage()
	// Named, because Docker drops an image without a name once a test removes the last name it was given.
	docker("tag", await Effect.runPromise(buildImage(context, dockerfile)), OWN_IMAGE)
	return OWN_IMAGE
}

const exited = (child: ChildProcess) =>
	new Promise<number | null>((resolve) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			resolve(child.exitCode)
		} else {
			child.once("exit", (code) => resolve(code))
		}
	})

const containers = () =>
	spawnSync("docker", ["ps", "-aq", "--filter", `label=checkfu.runner=${RUNNER_ID}`], {
		encoding: "utf8",
	})
		.stdout.split(/\s+/u)
		.filter((id) => id !== "")

/** The machine of one session: the runner may hold another session's at the same time. */
const machineOf = (sessionId: string): string =>
	spawnSync("docker", ["ps", "-aq", "--filter", `label=checkfu.session=${sessionId}`], {
		encoding: "utf8",
	}).stdout.trim()

const docker = (...args: ReadonlyArray<string>) => {
	const ran = spawnSync("docker", args, { encoding: "utf8" })
	expect(ran.status, ran.stderr).toBe(0)
}

/** The Docker commands that run now, what Docker holds, and the last lines of its own log. */
const hostState = () =>
	[
		"ps -eo pid,ppid,etime,args | grep '[d]ocker ' | cut -c1-240",
		"docker ps -a",
		"docker network ls",
		"docker image ls",
		"sudo -n journalctl -u docker -u containerd --since '-4 min' --no-pager | tail -n 60",
	]
		.map((command) => {
			const ran = spawnSync("sh", ["-c", command], { encoding: "utf8", timeout: 5000 })
			return `$ ${command}\n${ran.stdout}${ran.stderr}${ran.error?.message ?? ""}`
		})
		.join("\n")

const bash = (command: string): FakeOpenAIAction => ({
	kind: "tool_call",
	name: "bash",
	arguments: { command },
})

describe("a self_hosted environment runs its sessions' machines on `checkfu runner`", () => {
	let fakeOpenAI: FakeOpenAIResponsesServer
	let fakeGitHub: FakeGitHubServer
	let baseUrl: string
	let stop: (() => Promise<void>) | undefined
	let agentId: string
	let environmentId: string
	let key: string
	let image: string
	let runner: ChildProcess | undefined
	let installed: Awaited<ReturnType<typeof installCodingClients>>
	const runnerLogs: Array<string> = []
	/** What the runners of the running test did, with the time of each line. */
	const runnerHistory: Array<string> = []

	const helpers = piSessionHelpers({
		baseUrl: () => baseUrl,
		agentId: () => agentId,
		environmentId: () => environmentId,
	})

	const startRunner = (machineImage = image, flags: ReadonlyArray<string> = []) => {
		const child = installed.startCli(
			[
				"--base-url",
				baseUrl,
				"runner",
				"--environment",
				environmentId,
				"--image",
				machineImage,
				"--runner-id",
				RUNNER_ID,
				...flags,
			],
			{ CHECKFU_RUNNER_KEY: key },
		)
		const record = (line: string) =>
			runnerHistory.push(`${new Date().toISOString()} runner ${child.pid}: ${line.trimEnd()}`)
		const keep = (chunk: Buffer) => {
			const output = chunk.toString("utf8")
			runnerLogs.push(output)
			record(output)
		}
		record(`started ${flags.join(" ")}`)
		child.stdout?.on("data", keep)
		child.stderr?.on("data", keep)
		child.once("exit", (code, signal) => record(`exited with ${code ?? signal}`))
		runner = child
		return child
	}

	const turn = async (
		sessionId: string,
		turnNumber: number,
		prompt: string,
		steps: ReadonlyArray<FakeOpenAIAction>,
	) => {
		fakeOpenAI.setHandler(
			(request) =>
				(request.lastUserText === prompt ? steps[request.toolOutputs.length] : undefined) ?? {
					kind: "reply",
					text: `Done: ${request.toolOutputs.join(" | ")}`,
				},
		)
		const sent = await helpers.apiJson(`/v1/sessions/${sessionId}/events`, {
			method: "POST",
			body: { events: [userMessage(prompt)] },
		})
		expect(sent.status, JSON.stringify(sent.body)).toBe(200)
		await helpers.waitForSession(
			sessionId,
			(session) => session.status === "idle" && session.turn === turnNumber,
			150_000,
		)
		const last = fakeOpenAI.requests.findLast((request) => request.lastUserText === prompt)
		return last?.toolOutputs ?? []
	}

	beforeAll(async () => {
		await waitForDocker()
		installed = await installCodingClients()
		image = await resolveUnifiedSandboxImage()
		const started = await startPiSessionStack()
		fakeOpenAI = started.fakeOpenAI
		fakeGitHub = started.fakeGitHub
		baseUrl = started.worker.baseUrl
		stop = async () => {
			await started.worker.stop()
			await started.fakeOpenAI.close()
			await started.fakeGitHub.close()
		}
		agentId = started.agentId
		const environment = await helpers.createResource<{ readonly id: string }>("/v1/environments", {
			name: "Self-hosted",
			config: { type: "self_hosted" },
		})
		environmentId = environment.id
		const clients = await installed.connect(baseUrl, agentId, environmentId)
		const minted = await clients.createRunnerKey()
		if (minted.environment_id !== environmentId) {
			throw new Error("The installed CLI created a key for a different environment.")
		}
		key = minted.key
	}, 600_000)

	afterEach(async ({ task }) => {
		if (task.result?.state === "fail") {
			// Read before the runner is stopped, so a Docker command it still waits for is listed.
			process.stderr.write(
				[`Runners of "${task.name}":`, ...runnerHistory, hostState(), ""].join("\n"),
			)
		}
		runnerHistory.length = 0
		if (runner !== undefined) {
			// Stopped rather than killed: the next test's runner is then the only one that takes work.
			runner.kill("SIGINT")
			await exited(runner)
		}
		const left = containers()
		if (left.length > 0) {
			spawnSync("docker", ["rm", "-f", ...left])
		}
	}, 60_000)

	afterAll(async () => {
		await stop?.()
		await installed?.close()
		spawnSync("docker", ["rmi", "-f", OWN_IMAGE])
	}, 60_000)

	it(
		"runs bash and file tools through the installed CLI, recovers after a crash and cleans up on Ctrl-C",
		{
			timeout: 600_000,
			tags: ["acceptance"],
		},
		async () => {
			const crashing = startRunner()
			const session = await helpers.createSession()

			const first = await turn(session.id, 1, "Use the machine.", [
				{
					kind: "tool_call",
					name: "bash",
					arguments: { command: "echo self-hosted > /workspace/note.txt && uname -s" },
				},
				{ kind: "tool_call", name: "read", arguments: { path: "/workspace/note.txt" } },
				{
					kind: "tool_call",
					name: "write",
					arguments: { path: "/mnt/session/outputs/report.md", content: "from the runner" },
				},
			])
			expect(first.join("\n")).toContain("Linux")
			expect(first.join("\n")).toContain("self-hosted")
			expect(containers()).toHaveLength(1)
			await expect.poll(containers, { timeout: 90_000, interval: 250 }).toEqual([])
			// The runner's machine ran the workspace agent, which saved the workspace as commits.
			const commits = await helpers.apiJson<{
				readonly data: ReadonlyArray<{ readonly id: string }>
			}>(`/v1/sessions/${session.id}/workspace/commits`)
			expect(commits.status, JSON.stringify(commits.body)).toBe(200)
			expect(commits.body.data.length).toBeGreaterThan(0)
			const files = await helpers.apiJson<{
				readonly data: ReadonlyArray<{ readonly path: string }>
			}>(`/v1/sessions/${session.id}/workspace/files?path=/workspace`)
			expect(files.body.data.map(({ path }) => path)).toContain("/workspace/note.txt")
			const readSavedFiles = {
				kind: "tool_call",
				name: "bash",
				arguments: {
					command:
						"test ! -e /workspace/replacement-sentinel && cat /workspace/note.txt && cat /mnt/session/outputs/report.md",
				},
			} satisfies FakeOpenAIAction
			const saved = "self-hosted\nfrom the runner"
			expect(await turn(session.id, 2, "Wake the machine.", [readSavedFiles])).toEqual([saved])

			const runningMachines = containers()
			expect(runningMachines).toHaveLength(1)
			expect(spawnSync("docker", ["rm", "-f", ...runningMachines]).status).toBe(0)
			const replaced = await turn(session.id, 3, "Check the machine.", [
				{
					kind: "tool_call",
					name: "bash",
					arguments: { command: "touch /workspace/replacement-sentinel" },
				},
				readSavedFiles,
			])
			expect(replaced).toHaveLength(2)
			expect(replaced[0]).toContain("machine was replaced")
			expect(replaced[1]).toBe(saved)

			const crashed = turn(session.id, 4, "Run a slow command.", [
				{ kind: "tool_call", name: "bash", arguments: { command: "sleep 60; echo late" } },
			])
			const deadline = Date.now() + 60_000
			while (!fakeOpenAI.requests.some((r) => r.lastUserText === "Run a slow command.")) {
				if (Date.now() > deadline) {
					throw new Error("The slow command was never asked for.")
				}
				await sleep(200)
			}
			await sleep(3000)
			crashing.kill("SIGKILL")
			await exited(crashing)
			const slow = await crashed
			expect(slow.join("\n")).not.toContain("late")

			const stopping = startRunner()
			const recovered = await turn(session.id, 5, "Try again.", [
				{ kind: "tool_call", name: "bash", arguments: { command: "echo recovered" } },
			])
			expect(recovered.join("\n")).toContain("recovered")

			stopping.kill("SIGINT")
			stopping.kill("SIGINT")
			expect(await exited(stopping)).toBe(0)
			expect(containers()).toEqual([])
			expect(runnerLogs.join("")).not.toContain(key)
		},
	)

	it(
		"keeps memory saved after the runner's image was made from the session's own machine",
		{
			timeout: 600_000,
			tags: ["acceptance"],
		},
		async () => {
			const used = `checkfu-used-machine:${randomUUID()}`
			docker("tag", image, used)
			try {
				const running = startRunner(used)
				const store = await helpers.createResource<{ readonly id: string }>("/v1/memory_stores", {
					name: "Journal",
				})
				const session = await helpers.createResource<{ readonly id: string }>("/v1/sessions", {
					agent: agentId,
					environment_id: environmentId,
					resources: [{ type: "memory_store", memory_store_id: store.id }],
				})
				await turn(session.id, 1, "Write before the image.", [
					bash("echo before > /mnt/memory/journal/before.md"),
				])
				docker("commit", machineOf(session.id), used)
				await turn(session.id, 2, "Write after the image.", [
					bash("echo after > /mnt/memory/journal/after.md"),
				])
				const saved = { "/before.md": "before\n", "/after.md": "after\n" }
				expect(await helpers.storedMemories(store.id)).toEqual(saved)

				docker("rm", "-f", machineOf(session.id))
				const read = bash("cat /mnt/memory/journal/before.md /mnt/memory/journal/after.md")
				const replaced = await turn(session.id, 3, "Read the journal.", [read, read])
				expect(replaced[0]).toContain("machine was replaced")
				expect(replaced[1]).toMatch(/^before\nafter\n/u)
				expect(replaced[1]).toContain(
					"Any change made in /mnt/memory after the last save went with it.",
				)
				expect(replaced[1]).not.toContain("could not be read")
				expect(await helpers.storedMemories(store.id)).toEqual(saved)

				running.kill("SIGINT")
				running.kill("SIGINT")
				expect(await exited(running)).toBe(0)
			} finally {
				spawnSync("docker", ["rmi", "-f", used])
			}
		},
	)

	it(
		"gives sessions the folders named on the runner's command line, and writes only to a writable one",
		{
			timeout: 600_000,
			tags: ["acceptance"],
		},
		async () => {
			const folder = mkdtempSync(join(tmpdir(), "checkfu-host-"))
			const nested = join(folder, "docs", "nested")
			const onLinux = process.platform === "linux"
			try {
				const docs = join(folder, "docs")
				const out = join(folder, "out")
				mkdirSync(nested, { recursive: true })
				mkdirSync(out)
				if (onLinux) {
					const mounted = spawnSync("sudo", ["-n", "mount", "-t", "tmpfs", "tmpfs", nested], {
						encoding: "utf8",
					})
					expect(mounted.status, mounted.stderr).toBe(0)
				}
				writeFileSync(join(docs, "note.txt"), "from the host")
				const running = startRunner(image, ["--mount", `${docs}:docs`, "--mount", `${out}:out:rw`])
				const session = await helpers.createSession()
				const outputs = await turn(session.id, 1, "Use the mounted folders.", [
					{
						kind: "tool_call",
						name: "bash",
						arguments: {
							command:
								"ls /mnt/host; cat /mnt/host/docs/note.txt; echo; touch /mnt/host/docs/new 2>&1 || true; touch /mnt/host/docs/nested/new 2>&1 || true; echo written > /mnt/host/out/report.txt && echo workspace > /workspace/a.txt && cat /mnt/host/out/report.txt",
						},
					},
				])
				expect(outputs.join("\n")).toContain("docs\nout\nfrom the host\n")
				expect(outputs.join("\n").match(/Read-only file system/gu)).toHaveLength(2)
				expect(outputs.join("\n")).toContain("written")
				expect(readFileSync(join(out, "report.txt"), "utf8")).toBe("written\n")
				expect(statSync(join(out, "report.txt")).uid).toBe(process.getuid?.())
				const machine = () => machineOf(session.id)
				const left = machine()
				expect(left).not.toBe("")
				const capabilities = spawnSync(
					"docker",
					["inspect", "-f", '{{join .HostConfig.CapAdd " "}}', left],
					{ encoding: "utf8" },
				).stdout.trim()
				// GitHub's user has the agent's id already, so the image's user is given another one here.
				const renumbered = spawnSync(
					"docker",
					[
						"run",
						"--rm",
						"--cap-drop=ALL",
						...capabilities.split(" ").map((capability) => `--cap-add=${capability}`),
						"--security-opt=no-new-privileges",
						image,
						"sh",
						"-c",
						"usermod --non-unique --uid 4321 agent && chown agent /workspace && stat -c %u /workspace",
					],
					{ encoding: "utf8" },
				)
				expect(renumbered.stdout, renumbered.stderr).toBe("4321\n")

				running.kill("SIGKILL")
				await exited(running)
				expect(machine()).toBe(left)
				const restarted = startRunner(image, ["--mount", `${docs}:docs`])
				await expect.poll(machine, { timeout: 60_000 }).toBe("")
				restarted.kill("SIGINT")
				restarted.kill("SIGINT")
				expect(await exited(restarted)).toBe(0)
				expect(containers()).toEqual([])
			} finally {
				if (onLinux) {
					spawnSync("sudo", ["-n", "umount", nested])
				}
				rmSync(folder, { recursive: true, force: true })
			}
		},
	)

	it(
		"clones a private repository on the runner through Checkfu's relay after its forwarder stopped, its token never in the machine",
		{
			timeout: 600_000,
			tags: ["acceptance"],
		},
		async () => {
			const running = startRunner()
			const forwarder = `checkfu-runner-${RUNNER_ID}-${environmentId}-egress`
			const forwarderRuns = () =>
				spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", forwarder], {
					encoding: "utf8",
				}).stdout.trim()
			await expect.poll(forwarderRuns, { timeout: 60_000 }).toBe("true")
			// As after a restart of Docker, which leaves the forwarder stopped: the clone needs it.
			docker("stop", "-t", "0", forwarder)
			expect(forwarderRuns()).toBe("false")
			const before = fakeGitHub.requests.length
			const session = await helpers.createResource<{ readonly id: string }>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [
					{
						type: "github_repository",
						url: "https://github.com/acme/api",
						authorization_token: TEST_GITHUB_TOKEN,
					},
				],
			})
			const outputs = await turn(session.id, 1, "Read the private readme.", [
				{
					kind: "tool_call",
					name: "bash",
					arguments: {
						command:
							"cat /workspace/api/README.md && (env; git -C /workspace/api config --list) | grep -c ghp_ || true",
					},
				},
			])
			expect(outputs).toEqual(["# Acme API\n0"])
			const requests = fakeGitHub.requests.slice(before)
			expect(
				requests.some(
					(request) => request.path.endsWith("/git-upload-pack") && request.status === 200,
				),
			).toBe(true)
			running.kill("SIGINT")
			running.kill("SIGINT")
			expect(await exited(running)).toBe(0)
			expect(runnerLogs.join("")).not.toContain(TEST_GITHUB_TOKEN)
		},
	)

	it(
		"names the runner's reason in the session's error when it cannot start the machine, and prints it",
		{
			timeout: 600_000,
			tags: ["acceptance"],
		},
		async () => {
			const missing = "checkfu-machines/missing:none"
			// The egress forwarder runs the machine image too, so a runner left to make its own network would not start at all.
			const running = startRunner(missing, ["--network", "bridge"])
			const session = await helpers.createResource<{ readonly id: string }>("/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
				resources: [
					{
						type: "github_repository",
						url: "https://github.com/acme/api",
						authorization_token: TEST_GITHUB_TOKEN,
					},
				],
			})
			const fromLog = runnerLogs.length
			await turn(session.id, 1, "Use a machine that cannot start.", [
				{ kind: "tool_call", name: "bash", arguments: { command: "echo never" } },
			])
			const errors = (await helpers.listAllEvents(session.id)).flatMap((event) =>
				event.type === "session.error" ? [event.error] : [],
			)
			const last = errors.at(-1)
			expect(last?.type).toBe("machine_unavailable")
			expect(last?.message).toMatch(
				new RegExp(`^The self-hosted runner could not start the machine: .*${missing}`, "su"),
			)
			expect(runnerLogs.slice(fromLog).join("")).toContain(
				`Could not start the machine of session ${session.id}:`,
			)
			running.kill("SIGINT")
			running.kill("SIGINT")
			expect(await exited(running)).toBe(0)
			expect(containers()).toEqual([])
		},
	)
})
