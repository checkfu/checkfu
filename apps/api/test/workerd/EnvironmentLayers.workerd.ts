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
import type { MachineSetupPlan } from "../../src/Workspace/MachineSetup.ts"
import { IMAGE_BUILD, containerSandbox, docker } from "./ContainerSandbox.ts"
import { machineStartBudgets } from "./MachineStartBudget.ts"

const memoryStore = () => {
	const objects = new Map<string, Uint8Array>()
	const store = layerStoreOf({
		read: (key) => Promise.resolve(objects.get(key) ?? null),
		write: (key, bytes) => {
			objects.set(key, bytes)
			return Promise.resolve()
		},
		remove: (key) => {
			objects.delete(key)
			return Promise.resolve()
		},
	})
	return { store, objects }
}

const sh = async (sandbox: Sandbox, script: string) =>
	(await Effect.runPromise(sandbox.exec(["bash", "-c", script]))).stdout.trim()

// A setup that writes into /usr/local/bin, as an install script does.
const planFor = (mode: string): MachineSetupPlan => ({
	script: [
		"set -e",
		String.raw`printf '#!/bin/sh\necho tool\n' > /usr/local/bin/checkfu-tool`,
		"chmod 0755 /usr/local/bin/checkfu-tool",
		`mkdir -p /srv && printf ${mode} > /srv/mode`,
	].join("\n"),
})

describe("environment layers in containers of the machine's image", () => {
	let image = ""
	const containers: Array<string> = []
	const machine = async (): Promise<Sandbox> => {
		const started = await docker(["run", "--detach", "--rm", image, "sleep", "infinity"])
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

	it(
		"builds setup once in its own machine and restores it on later machines without running setup",
		{ timeout: 120_000 },
		async () => {
			const plan: MachineSetupPlan = {
				script: [
					"set -e",
					String.raw`printf '#!/bin/sh\necho layer-ok\n' > /usr/local/bin/checkfu-layer-proof`,
					"chmod 0755 /usr/local/bin/checkfu-layer-proof",
					"mkdir -p /opt/archived && printf kept > /opt/archived/old.txt",
					"touch -d 2001-01-01 /opt/archived/old.txt",
					"useradd --system --no-create-home checkfu-layer-user",
					"printf scratch > /tmp/setup-scratch.txt",
					"mkdir /layered-top && printf top > /layered-top/file",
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
				expect(await sh(restored, "checkfu-layer-proof")).toBe("layer-ok")
				expect(await sh(restored, "cat /opt/archived/old.txt")).toBe("kept")
				expect(await sh(restored, "cat /tmp/setup-scratch.txt")).toBe("scratch")
				expect(await sh(restored, "cat /layered-top/file")).toBe("top")
				expect(await sh(restored, "tail -n1 /home/agent/.profile")).toBe("export LAYER=1")
				expect(await sh(restored, "stat -c %U /home/agent/.profile")).toBe("agent")
				expect(await sh(restored, "id -u checkfu-layer-user >/dev/null && echo present")).toBe(
					"present",
				)
				expect(await sh(restored, "test ! -e /var/lib/checkfu-setup && echo never-ran")).toBe(
					"never-ran",
				)
				expect(await sh(restored, "ls /tmp | grep -c checkfu-layer- || true")).toBe("0")
			}
		},
	)

	it(
		"sets a running machine up again after its environment changes, though its earlier setup wrote into /usr/local/bin (KIR-1508)",
		{ timeout: 180_000 },
		async () => {
			const { store } = memoryStore()
			const { built, provisioner } = builds(store)
			const running = await machine()
			expect(await provisionFromLayer(running, planFor("one"), provisioner)).toMatchObject({
				ok: true,
			})
			expect(await sh(running, "cat /srv/mode")).toBe("one")

			expect(await provisionFromLayer(running, planFor("two"), provisioner)).toMatchObject({
				ok: true,
			})
			expect(built).toHaveLength(2)
			expect(await sh(running, "cat /srv/mode")).toBe("two")
			expect(await sh(running, "checkfu-tool")).toBe("tool")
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
