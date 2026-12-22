import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { realpathSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { stripVTControlCharacters } from "node:util"
import { setTimeout as sleep } from "node:timers/promises"

const root = realpathSync("node_modules") + "/"
for (const specifier of [
	"@checkfu/api/Api",
	"@checkfu/api/ApiWorker",
	"@checkfu/api/Harness/SessionHost",
	"@checkfu/api/Repo/RepoWorker",
	"@checkfu/api/Tenant/TenantWorker",
	"@checkfu/api/Harness/SessionHostWorker",
	"@checkfu/api/public/openapi.json",
]) {
	const resolved = realpathSync(fileURLToPath(import.meta.resolve(specifier)))
	assert.ok(resolved.startsWith(root), specifier + " resolved outside the install")
	if (specifier.endsWith(".json")) {
		assert.ok(JSON.parse(readFileSync(resolved, "utf8")).paths["/v1/agents"])
	}
}
// Type declarations can survive the removal of a runtime export.
await import("./Api.ts")
await import("./Session.ts")
const child = spawn(
	"node_modules/.bin/alchemy",
	["dev", "--stage", "installed-" + process.pid, "--no-input", "--env-file", "local.env"],
	{ detached: true, stdio: ["ignore", "pipe", "pipe"] },
)
let log = ""
let checked = false
const record = (data) => {
	log += data
}
child.stdout.on("data", record)
child.stderr.on("data", record)
try {
	const until = Date.now() + 360_000
	while (Date.now() < until && child.exitCode === null && child.signalCode === null) {
		const messages = stripVTControlCharacters(log)
		if (messages.includes("run failed")) {
			break
		}
		const urlOf = (name) =>
			messages.split("[" + name + "] ready at ")[1]?.match(/^http:\/\/[^\s]+/)?.[0]
		const api = urlOf("ApiWorker")
		const host = urlOf("PiHarnessWorker")
		if (api && host && /Done: \d+ succeeded/.test(messages)) {
			for (const [target, path, status] of [
				[api, "/v1/agents?limit=1", 200],
				[host, "/", 404],
			]) {
				const reply = await fetch(new URL(path, target), {
					headers: { authorization: "Bearer local-test-key" },
					signal: AbortSignal.timeout(10_000),
				})
				assert.equal(reply.status, status, path)
				if (status === 200) {
					assert.ok(Array.isArray((await reply.json()).data))
				} else {
					await reply.body?.cancel()
				}
				process.stdout.write(`${path} ${reply.status}\n`)
			}
			checked = true
			break
		}
		await sleep(300)
	}
	assert.ok(checked, log.slice(-4000))
} finally {
	if (child.pid && child.exitCode === null && child.signalCode === null) {
		process.kill(-child.pid, "SIGTERM")
	}
}
