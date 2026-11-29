import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { fetchReleasedClients, releasedClients } from "./ReleasedClients.ts"

it("stages a released-client cohort only after checking the pinned integrity of every archive", async () => {
	const archive = await mkdtemp(join(tmpdir(), "checkfu-released-clients-"))
	try {
		const destination = join(archive, "staged")
		await Promise.all(
			releasedClients.map((release) => writeFile(join(archive, release.file), "replacement bytes")),
		)
		await expect(fetchReleasedClients(destination, archive)).rejects.toThrow(
			"Integrity mismatch for",
		)
		await expect(readdir(destination)).rejects.toMatchObject({ code: "ENOENT" })
	} finally {
		await rm(archive, { recursive: true, force: true })
	}
})
