import { ChildProcess, spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { localD1File, localR2File, removeStage } from "./StageCleanup.ts"
import { stopWorkerProcess } from "./WorkerdStack.ts"

const dirs: Array<string> = []

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true })
	}
})

const write = (root: string, path: string, content = "") => {
	mkdirSync(dirname(join(root, path)), { recursive: true })
	writeFileSync(join(root, path), content)
}

const stage = (
	root: string,
	name: string,
	workerName: string,
	databaseId: string,
): ReadonlyArray<string> => {
	write(
		root,
		`state/Checkfu/${name}/ListingDatabase.json`,
		JSON.stringify({
			logicalId: "ListingDatabase",
			resourceType: "Cloudflare.D1Database",
			attr: { databaseId },
		}),
	)
	const database = localD1File(databaseId)
	const gateway = `local/cache/alchemy-d1-gateway-${databaseId.replace(":", "-")}`
	for (const path of [database, `${database}-shm`, `${database}-wal`]) {
		write(root, `local/d1/cloudflare-runtime-D1DatabaseObject/${path}`)
	}
	write(root, `${gateway}/blob`)
	const bucketName = `dev:${databaseId.slice(4)}`
	write(
		root,
		`state/Checkfu/${name}/ArtifactBucket.json`,
		JSON.stringify({
			logicalId: "ArtifactBucket",
			resourceType: "Cloudflare.R2.Bucket",
			attr: { bucketName },
		}),
	)
	const bucket = localR2File(bucketName)
	for (const path of [bucket, `${bucket}-shm`, `${bucket}-wal`]) {
		write(root, `local/r2/cloudflare-runtime-R2BucketObject/${path}`)
	}
	const blobs = `local/r2/${bucketName.replace(":", "_")}`
	write(root, `${blobs}/blobs/0123`)
	write(
		root,
		`state/Checkfu/${name}/ApiWorker.json`,
		JSON.stringify({
			logicalId: "ApiWorker",
			resourceType: "Cloudflare.Worker",
			attr: { workerName },
		}),
	)
	write(
		root,
		`state/Checkfu/${name}/Checkfu.DomainBackfill.json`,
		JSON.stringify({ logicalId: "Checkfu.DomainBackfill", resourceType: "Cloudflare.Workflow" }),
	)
	const left = [
		`bundles/Checkfu-${name}-ApiWorker/ApiWorker.js`,
		`local/cache/${workerName}/blob`,
		`local/${workerName}-Checkfu.SessionAggregate/metadata.sqlite`,
		`local/workflows/${workerName}-checkfu-doma-2159c24b/state`,
	]
	for (const path of left) {
		write(root, path)
	}
	return [
		`state/Checkfu/${name}`,
		`local/d1/cloudflare-runtime-D1DatabaseObject/${database}`,
		`local/d1/cloudflare-runtime-D1DatabaseObject/${database}-wal`,
		gateway,
		`local/r2/cloudflare-runtime-R2BucketObject/${bucket}`,
		`local/r2/cloudflare-runtime-R2BucketObject/${bucket}-wal`,
		blobs,
		...left.map((path) => path.split("/").slice(0, -1).join("/")),
	]
}

describe("removing a local stage", () => {
	it.skipIf(process.platform === "win32")(
		"lets the exec child flush before its supervisor exits",
		async () => {
			const root = mkdtempSync(join(tmpdir(), "checkfu-alchemy-"))
			dirs.push(root)
			const flushed = join(root, "flushed")
			const worker = `
			process.once("SIGTERM", () => {
				require("node:fs").writeFileSync(process.argv[1], "flushed")
				process.exit(0)
			})
			process.stdout.write("ready")
			setInterval(() => {}, 1000)
		`
			const supervisor = spawn(
				process.execPath,
				[
					"-e",
					`const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(worker)}, process.argv[1]], {
				stdio: "inherit",
			})
			process.once("SIGTERM", () => setTimeout(() => child.kill("SIGKILL"), 1000))
			child.once("exit", () => process.exit(0))`,
					flushed,
				],
				{ stdio: ["ignore", "pipe", "pipe"], detached: true },
			)
			const closed = once(supervisor, "close").then(() => undefined)
			await once(supervisor.stdout, "data")
			await stopWorkerProcess(supervisor, closed)
			expect(existsSync(flushed)).toBe(true)
		},
	)

	it("waits for the worker inherited from an already exited supervisor to flush its state", async () => {
		const root = mkdtempSync(join(tmpdir(), "checkfu-alchemy-"))
		dirs.push(root)
		const flushed = join(root, "flushed")
		const worker = `
			const { writeFileSync } = require("node:fs")
			process.stdin.once("end", () => {
				setTimeout(() => writeFileSync(process.argv[1], "flushed"), 250)
			})
			process.stdin.resume()
		`
		const supervisor = spawn(
			process.execPath,
			[
				"-e",
				`const { spawn } = require("node:child_process")
				process.once("SIGTERM", () => process.exit(0))
				spawn(process.execPath, ["-e", ${JSON.stringify(worker)}, process.argv[1]], {
					stdio: ["pipe", "inherit", "inherit"],
				})
				process.stdout.write("ready")`,
				flushed,
			],
			{ stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
		)
		const closed = new Promise<void>((resolve) => {
			supervisor.once("close", () => resolve())
		})
		await once(supervisor.stdout, "data")
		const exited = once(supervisor, "exit")
		supervisor.kill("SIGTERM")
		await exited
		try {
			await stopWorkerProcess(supervisor, closed)
			expect(existsSync(flushed)).toBe(true)
		} finally {
			await closed
		}
	})

	it("never falls back to a supervisor PID after the supervisor exits", async () => {
		vi.useFakeTimers()
		const pid = 4219
		const supervisor = Object.assign(new ChildProcess(), { pid, exitCode: 0 })
		const signalProcess = vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("Process group is gone.")
		})
		const killSupervisor = vi.spyOn(supervisor, "kill")
		try {
			const closed = Promise.withResolvers<void>()
			const result = expect(stopWorkerProcess(supervisor, closed.promise)).rejects.toThrow(
				"The owned Worker process did not close after SIGKILL.",
			)
			await vi.advanceTimersByTimeAsync(15_000)
			await result
			expect(signalProcess.mock.calls).toEqual(
				process.platform === "win32" ? [] : [[-pid, "SIGKILL"]],
			)
			expect(killSupervisor).not.toHaveBeenCalled()
		} finally {
			signalProcess.mockRestore()
			killSupervisor.mockRestore()
			vi.useRealTimers()
		}
	})

	it("names a local D1 database's file as workerd does", () => {
		expect(localD1File("dev:3a201637-a57a-4169-ab9a-2ae735d8d3a4")).toBe(
			"ccf08b91265da79b9c69dca6a8892ae647e02ca6dba45a25566dd51e80dfc8bb.sqlite",
		)
	})

	it("removes the stage's Worker data and leaves a stage whose name starts with it", () => {
		const root = mkdtempSync(join(tmpdir(), "checkfu-alchemy-"))
		dirs.push(root)
		const removed = stage(
			root,
			"wd-a",
			"checkfu-apiworker-wd-a-bioatxeuafooaq6u",
			"dev:3a201637-a57a-4169-ab9a-2ae735d8d3a4",
		)
		const kept = stage(
			root,
			"wd-a-debug",
			"checkfu-apiworker-wd-a-debug-pvulsnfwd6s6iu2h",
			"dev:7d0e2b1c-5f3a-4e8b-9c6d-0a1b2c3d4e5f",
		)
		write(root, "log/run.ndjson")
		write(root, "local/r2/cloudflare-runtime-R2BucketObject/metadata.sqlite")

		removeStage(root, "Checkfu", "wd-a")

		expect(removed.filter((path) => existsSync(join(root, path)))).toEqual([])
		expect(kept.filter((path) => !existsSync(join(root, path)))).toEqual([])
		expect(existsSync(join(root, "log/run.ndjson"))).toBe(true)
		expect(
			existsSync(join(root, "local/r2/cloudflare-runtime-R2BucketObject/metadata.sqlite")),
		).toBe(true)
	})

	it("removes the bundles of a stage that stopped before writing its state, and no one else's", () => {
		const root = mkdtempSync(join(tmpdir(), "checkfu-alchemy-"))
		dirs.push(root)
		const bundles = ["bundles/Checkfu-wd-a-ApiWorker", "bundles/Checkfu-wd-a-McpWorker"]
		for (const bundle of bundles) {
			write(root, `${bundle}/Worker.js`)
		}
		const kept = stage(
			root,
			"wd-a-debug",
			"checkfu-apiworker-wd-a-debug-pvulsnfwd6s6iu2h",
			"dev:7d0e2b1c-5f3a-4e8b-9c6d-0a1b2c3d4e5f",
		)

		removeStage(root, "Checkfu", "wd-a")

		expect(bundles.filter((path) => existsSync(join(root, path)))).toEqual([])
		expect(kept.filter((path) => !existsSync(join(root, path)))).toEqual([])
	})
})
