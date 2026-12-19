import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import * as Schema from "effect/Schema"

// Records what this release's server stores, as packages/domain/test/fixtures/server-v<version>.json,
// and the storage names its source reads, as apps/api/test/fixtures/storage-reads/v<version>.json.
const root = new URL("../../", import.meta.url)
const { version } = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
)(readFileSync(new URL("apps/cli/package.json", root), "utf8"))
const fixture = fileURLToPath(
	new URL(`packages/domain/test/fixtures/server-v${version}.json`, root),
)

if (existsSync(fixture)) {
	process.stdout.write(`Storage of server v${version} is already recorded in ${fixture}.\n`)
} else {
	execFileSync(
		"bun",
		["run", "--cwd", "apps/api", "test:workerd", "test/workerd/RecordStorage.workerd.ts"],
		{
			cwd: fileURLToPath(root),
			stdio: "inherit",
			env: { ...process.env, CHECKFU_RECORD_STORAGE: fixture },
		},
	)
	if (!existsSync(fixture)) {
		throw new Error(`The recording run wrote no ${fixture}.`)
	}
	process.stdout.write(`Recorded the storage of server v${version} in ${fixture}.\n`)
}

execFileSync("bun", ["test/helpers/StorageReads.ts", `v${version}`], {
	cwd: fileURLToPath(new URL("apps/api/", root)),
	stdio: "inherit",
})
