import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { promisify } from "node:util"
import { expect, it } from "vitest"
import { indexedProviderRoute } from "../../apps/api/src/Connection/StoredProviderSource.ts"

it("previews the installed provider routes offline before any key is sent", async () => {
	const page = await readFile(
		new URL("../../apps/docs/concepts/models-and-providers.mdx", import.meta.url),
		"utf8",
	)
	const source = page.split("### 2. Indexed providers")[1]?.split("bun -e '")[1]?.split("\n'")[0]
	if (!source) {
		throw new Error("Missing provider preview")
	}
	const { stdout } = await promisify(execFile)("bun", ["-e", source], {
		cwd: new URL("../../apps/api/", import.meta.url),
	})
	const rows = stdout.trim().split("\n")
	expect(rows.length).toBeGreaterThan(0)
	for (const row of rows) {
		const [id = "", url, format] = row.split("\t")
		expect(indexedProviderRoute(id)).toMatchObject({ base_url: url, format })
	}
})
