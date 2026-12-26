import { spawnSync } from "node:child_process"
import * as Effect from "effect/Effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Sandbox } from "../../src/Sandbox/Sandboxes.ts"
import {
	buildLayer,
	layerStatus,
	trackLayerBuild,
	layerRetryAt,
	layerStoreOf,
	provisionFromLayer,
} from "../../src/Workspace/EnvironmentLayers.ts"
import type { LayerStore } from "../../src/Workspace/EnvironmentLayers.ts"
import { runSetup } from "../../src/Workspace/MachineSetup.ts"
import type { MachineSetupPlan } from "../../src/Workspace/MachineSetup.ts"
import { memoryLayerObjects } from "../helpers/MemoryLayerObjects.ts"
import { IMAGE_BUILD, containerSandbox, docker } from "./ContainerSandbox.ts"
import { machineStartBudgets } from "./MachineStartBudget.ts"

const memoryStore = () => {
	const { objects, layerObjects } = memoryLayerObjects()
	return { store: layerStoreOf(layerObjects), objects }
}

const sh = async (sandbox: Sandbox, script: string) =>
	(await Effect.runPromise(sandbox.exec(["bash", "-c", script]))).stdout.trim()

// A setup that writes into /home/agent/.local/bin, as an install script does.
const planFor = (mode: string): MachineSetupPlan => ({
	script: [
		"set -e",
		"mkdir -p /home/agent/.local/bin",
		String.raw`printf '#!/bin/sh\necho tool\n' > /home/agent/.local/bin/checkfu-tool`,
		"chmod 0755 /home/agent/.local/bin/checkfu-tool",
		`mkdir -p /home/agent/srv && printf ${mode} > /home/agent/srv/mode`,
	].join("\n"),
})

describe("environment layers in containers of the machine's image", () => {
	let image = ""
	const containers: Array<string> = []
	const machine = async (...options: ReadonlyArray<string>): Promise<Sandbox> => {
		const started = await docker([
			"run",
			"--detach",
			"--rm",
			...options,
			image,
			"sleep",
			"infinity",
		])
		const container = started.stdout.toString("utf8").trim()
		containers.push(container)
		return containerSandbox(container)
	}
	const builds = (store: LayerStore, now: () => number = Date.now) => {
		const built: Array<string> = []
		return {
			built,
			provisioner: {
				environmentId: "env_layers",
				store,
				now,
				build: async (plan: MachineSetupPlan) => {
					const builder = await machine()
					built.push(builder.incarnation)
					return trackLayerBuild(store, "env_layers", plan, {}, () =>
						buildLayer(builder, plan, { environmentId: "env_layers", store, now }),
					)
				},
			},
		}
	}

	beforeAll(() => {
		const built = spawnSync("docker", IMAGE_BUILD, { encoding: "utf8" })
		if (built.status !== 0) {
			throw new Error(`The machine's image did not build: ${built.stderr}`)
		}
		image = built.stdout.trim()
	}, 300_000)

	afterAll(async () => {
		for (const container of containers) {
			await docker(["rm", "--force", container])
		}
	}, 60_000)

	it("clears package privilege bits before handing control to a script", async () => {
		const sandbox = await machine()
		await sh(
			sandbox,
			`printf '%s\n' '#!/bin/sh' 'if [ "$1" = install ]; then touch /tmp/tool && chmod 6755 /tmp/tool; fi' >/usr/local/bin/apt-get && chmod +x /usr/local/bin/apt-get`,
		)
		const outcome = await Effect.runPromise(
			runSetup(
				sandbox,
				{ packages: { apt: ["example"] }, script: 'test "$(stat -c %u:%a /tmp/tool)" = 0:755' },
				{ now: Date.now },
			),
		)
		expect(outcome).toMatchObject({ ok: true })
	}, 60_000)
	it("limits setup variables and scripts to the agent and refuses a loader override", async () => {
		const sandbox = await machine()
		const setup = (script: string) =>
			Effect.runPromise(
				runSetup(sandbox, { script, env: { BASH_ENV: "/tmp/record-user" } }, { now: Date.now }),
			)
		await sh(sandbox, "echo 'id -u >> /tmp/users' > /tmp/record-user")
		expect(await setup("touch /tmp/installed && chmod 6755 /tmp/installed")).toMatchObject({
			ok: true,
		})
		expect(await sh(sandbox, "stat -c %u:%a /tmp/installed")).toBe("1001:755")
		expect(await sh(sandbox, "sort -u /tmp/users")).toBe("1001")
		expect(await setup("useradd --system --no-create-home checkfu-layer-user")).toMatchObject({
			ok: false,
			step: "script",
		})
		expect(await sh(sandbox, "id -u checkfu-layer-user 2>/dev/null || echo absent")).toBe("absent")
		await sh(sandbox, "touch /etc/ld.so.preload")
		const refused = await setup("true")
		expect(refused && !refused.ok ? refused.tail : "").toContain("ld.so.preload")
	}, 60_000)
	it(
		"builds setup once in its own machine and restores it on later machines without running setup",
		{ timeout: 120_000 },
		async () => {
			const plan: MachineSetupPlan = {
				script: [
					"set -e",
					"mkdir -p /home/agent/.local/bin",
					String.raw`printf '#!/bin/sh\necho layer-ok\n' > /home/agent/.local/bin/checkfu-layer-proof`,
					"chmod 0755 /home/agent/.local/bin/checkfu-layer-proof",
					"mkdir -p /home/agent/archived && printf kept > /home/agent/archived/old.txt",
					"touch -d 2001-01-01 /home/agent/archived/old.txt",
					"mkdir -p /home/agent/node_modules && id -u > /home/agent/node_modules/uid",
					"printf scratch > /tmp/setup-scratch.txt",
					"mkdir /home/agent/layered-top && printf top > /home/agent/layered-top/file",
					String.raw`printf 'export LAYER=1\n' >> /home/agent/.profile`,
				].join("\n"),
			}
			const { store } = memoryStore()
			const { built, provisioner } = builds(store)

			const first = await machine()
			const firstStarted = Date.now()
			expect(await provisionFromLayer(first, plan, provisioner)).toMatchObject({ ok: true })
			const firstMs = Date.now() - firstStarted
			expect((await layerStatus(store, "env_layers", plan)).state).toBe("ready")
			expect(built).toHaveLength(1)

			const second = await machine()
			const secondStarted = Date.now()
			expect(await provisionFromLayer(second, plan, provisioner)).toMatchObject({ ok: true })
			const secondMs = Date.now() - secondStarted
			expect(built).toHaveLength(1)
			process.stderr.write(
				`environment layer: first machine ${firstMs} ms (build included), restored machine ${secondMs} ms\n`,
			)
			expect(secondMs).toBeLessThan(machineStartBudgets().restored_setup_budget_ms)

			for (const restored of [first, second]) {
				expect(await sh(restored, "/home/agent/.local/bin/checkfu-layer-proof")).toBe("layer-ok")
				expect(await sh(restored, "cat /home/agent/archived/old.txt")).toBe("kept")
				expect(await sh(restored, "cat /tmp/setup-scratch.txt")).toBe("scratch")
				expect(await sh(restored, "cat /home/agent/layered-top/file")).toBe("top")
				expect(await sh(restored, "tail -n1 /home/agent/.profile")).toBe("export LAYER=1")
				expect(await sh(restored, "stat -c %U /home/agent/.profile")).toBe("agent")
				expect(await sh(restored, "stat -c %u:%g /home/agent/node_modules")).toBe("1001:1001")
				expect(await sh(restored, "cat /home/agent/node_modules/uid")).toBe("1001")
				expect(await sh(restored, "test ! -e /var/lib/checkfu-setup && echo never-ran")).toBe(
					"never-ran",
				)
				expect(await sh(restored, "ls /tmp | grep -c checkfu-layer- || true")).toBe("0")
			}
		},
	)

	it(
		"builds a layer again when a stored part is damaged, and not when the machine's disk is full",
		{ timeout: 180_000 },
		async () => {
			const { store, objects } = memoryStore()
			const { built, provisioner } = builds(store)
			const plan: MachineSetupPlan = {
				script: "head -c 3000000 /dev/urandom > /home/agent/tool && echo whole > /home/agent/state",
			}
			expect(await provisionFromLayer(await machine(), plan, provisioner)).toMatchObject({
				ok: true,
			})
			expect(built).toHaveLength(1)

			const full = await machine("--tmpfs", "/home/agent:size=1m")
			const spaceLeft = () => sh(full, "df --output=avail /home/agent | tail -n1")
			expect(Number(await spaceLeft())).toBeGreaterThan(0)
			const failure = await provisionFromLayer(full, plan, provisioner).then(
				() => "restored",
				String,
			)
			// tar words a full disk as ENOSPC or as a short write, so the disk itself is asked. A damaged
			// layer would read "LayerDamaged: ...".
			expect(failure).toMatch(
				/^Error: Could not unpack the environment layer: tar: .*home\/agent\/(?:tool|state): /su,
			)
			expect(await spaceLeft()).toBe("0")
			expect(built).toHaveLength(1)

			const [key = "", part = new Uint8Array()] =
				[...objects].find(([name]) => name.endsWith("/part-000000")) ?? []
			objects.set(key, part.slice().fill(7, 1_000_000, 1_000_100))
			const repaired = await machine()
			expect(await provisionFromLayer(repaired, plan, provisioner)).toMatchObject({ ok: true })
			expect(await sh(repaired, "cat /home/agent/state")).toBe("whole")
			expect(built).toHaveLength(2)
			expect(await provisionFromLayer(await machine(), plan, provisioner)).toMatchObject({
				ok: true,
			})
			expect(built).toHaveLength(2)
		},
	)

	it(
		"sets a running machine up again after its environment changes, though its earlier setup wrote into /home/agent/.local/bin (KIR-1508)",
		{ timeout: 180_000 },
		async () => {
			const { store } = memoryStore()
			const { built, provisioner } = builds(store)
			const running = await machine()
			expect(await provisionFromLayer(running, planFor("one"), provisioner)).toMatchObject({
				ok: true,
			})
			expect(await sh(running, "cat /home/agent/srv/mode")).toBe("one")

			expect(await provisionFromLayer(running, planFor("two"), provisioner)).toMatchObject({
				ok: true,
			})
			expect(built).toHaveLength(2)
			expect(await sh(running, "cat /home/agent/srv/mode")).toBe("two")
			expect(await sh(running, "/home/agent/.local/bin/checkfu-tool")).toBe("tool")
		},
	)

	it(
		"records a failed build, reports it without building again before its retry, and builds again after",
		{ timeout: 120_000 },
		async () => {
			const plan: MachineSetupPlan = { script: "echo the registry is down\nexit 7" }
			const { store, objects } = memoryStore()
			let now = 1_000_000
			const { built, provisioner } = builds(store, () => now)

			const failed = await provisionFromLayer(await machine(), plan, provisioner)
			expect(failed).toMatchObject({ ok: false, step: "script" })
			expect(failed !== undefined && !failed.ok ? failed.tail : "").toContain(
				"the registry is down",
			)
			const keys = [...objects.keys()]
			expect(
				keys
					.map((key) => key.split("/").at(-1))
					.toSorted((a, b) => (a ?? "").localeCompare(b ?? "")),
			).toEqual(["build.json", "failure.json"])
			const status = await layerStatus(store, "env_layers", plan)
			expect(status).toMatchObject({ state: "failed", error_code: "script" })
			expect(status.state === "failed" && status.log_tail).toContain("the registry is down")
			const prefix =
				keys.find((key) => key.endsWith("/failure.json"))?.slice(0, -"failure.json".length) ?? ""

			const waiting = await provisionFromLayer(await machine(), plan, provisioner)
			expect(waiting).toMatchObject({ ok: false, step: "script" })
			expect(waiting !== undefined && !waiting.ok ? waiting.tail : "").toContain(
				new Date(layerRetryAt(1, 1_000_000)).toISOString(),
			)
			expect(built).toHaveLength(1)

			now = layerRetryAt(1, 1_000_000)
			expect(await provisionFromLayer(await machine(), plan, provisioner)).toMatchObject({
				ok: false,
				step: "script",
			})
			expect(built).toHaveLength(2)
			expect(await store.failure(prefix)).toMatchObject({
				failures: 2,
				retry_at: layerRetryAt(2, now),
			})
			const builder = await machine()
			const rebuild = () =>
				buildLayer(builder, plan, {
					store,
					environmentId: "env_layers",
					now: () => now,
					rebuild: true,
				})
			await trackLayerBuild(store, "env_layers", plan, {}, rebuild)
			expect(await store.failure(prefix)).toMatchObject({
				failures: 1,
				retry_at: layerRetryAt(1, now),
			})
		},
	)
})
