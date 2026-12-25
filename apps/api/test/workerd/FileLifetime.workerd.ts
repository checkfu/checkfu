import { readdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import {
	outboxCrashFixture,
	parseResponseJson,
	stageAlchemyDirectory,
	startAlchemyDev,
} from "./WorkerdStack.ts"

const UNUSED_UPSTREAM = "http://127.0.0.1:1"
const start = (stage?: string) =>
	startAlchemyDev(UNUSED_UPSTREAM, UNUSED_UPSTREAM, stage, { fixture: outboxCrashFixture })

const READY = { status: "ready", stored: true, announced: 0 }
const DELETED = { status: "deleted", stored: false, announced: 1 }

/**
 * Takes the alarms of a stopped stage's tenants away and leaves the jobs they would run, as a
 * migration leaves a tenant that had no alarm. workerd keeps an alarm in the object's own file and
 * in one for all objects of the class.
 */
const dropTenantAlarms = (stage: string): number => {
	const local = join(stageAlchemyDirectory(stage), "local")
	let dropped = 0
	for (const { name } of readdirSync(local, { withFileTypes: true }).filter((entry) =>
		entry.isDirectory(),
	)) {
		const directory = join(local, name)
		for (const file of readdirSync(directory)) {
			if (!/^[0-9a-f]{64}\.sqlite$/u.test(file)) {
				continue
			}
			using object = new DatabaseSync(join(directory, file))
			const files = object.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'files_v2'").get()
			if (files !== undefined) {
				object.exec("DELETE FROM _cf_METADATA WHERE key = 1")
				using alarms = new DatabaseSync(join(directory, "metadata.sqlite"))
				dropped += Number(alarms.prepare("DELETE FROM _cf_ALARM").run().changes)
			}
		}
	}
	return dropped
}

it(
	"deletes a File and its bytes when its lifetime ends, also after a kill and in a tenant without an alarm",
	{ timeout: 300_000 },
	async () => {
		let worker = await start()
		try {
			const call = async (method: "GET" | "POST", query: string) => {
				const path = `/lifetime?${query}`
				const response = await fetch(`${worker.baseUrl}${path}`, { method })
				const raw = await response.text()
				expect(response.status, raw).toBe(200)
				return parseResponseJson<unknown>(method, path, response.status, raw)
			}
			const read = (id: string) => call("GET", `id=${id}`)

			expect(await call("POST", "id=file_kept&seconds=0")).toEqual(READY)
			expect(await call("POST", "id=file_short&seconds=5")).toEqual(READY)
			await expect.poll(() => read("file_short"), { timeout: 30_000 }).toEqual(DELETED)

			expect(await call("POST", "id=file_killed&seconds=15")).toEqual(READY)
			const { stage } = worker
			await worker.crash()
			worker = await start(stage)
			await expect.poll(() => read("file_killed"), { timeout: 45_000 }).toEqual(DELETED)

			expect(await call("POST", "id=file_unarmed&seconds=15")).toEqual(READY)
			await worker.crash()
			expect(dropTenantAlarms(stage)).toBeGreaterThan(0)
			worker = await start(stage)
			await expect.poll(() => read("file_unarmed"), { timeout: 45_000 }).toEqual(DELETED)

			expect(await read("file_short")).toEqual(DELETED)
			expect(await read("file_kept")).toEqual(READY)
		} finally {
			await worker.stop()
		}
	},
)
