import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import * as Schema from "effect/Schema"
import { packTar } from "modern-tar"
import { integrityOf, QUALIFIED_RECORD } from "./Build.ts"

export const createQualifiedEvidence = async (qualified: string, checkout: string) => {
	mkdirSync(qualified)
	const decodeVersion = Schema.decodeSync(
		Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
	)
	const packages = await Promise.all(
		(
			[
				["checkfu", "checkfu", "apps/cli"],
				["@checkfu/sdk", "checkfu-sdk", "packages/sdk"],
			] as const
		).map(async ([name, stem, sourceDirectory]) => {
			const { version } = decodeVersion(
				readFileSync(join(checkout, sourceDirectory, "package.json"), "utf8"),
			)
			const body = JSON.stringify({ name, version })
			const bytes = gzipSync(
				await packTar([
					{
						header: { name: "package/package.json", type: "file", size: Buffer.byteLength(body) },
						body,
					},
				]),
			)
			const filename = `${stem}-${version}.tgz`
			writeFileSync(join(qualified, filename), bytes)
			return { name, version, filename, size: bytes.byteLength, integrity: integrityOf(bytes) }
		}),
	)
	const recordPath = join(qualified, QUALIFIED_RECORD)
	const record = JSON.stringify({
		commit: execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: checkout,
			encoding: "utf8",
		}).trim(),
		source: "commit",
		packages,
	})
	writeFileSync(recordPath, record)
	const candidateIntegrity = integrityOf(record)
	return { record, recordPath, candidateIntegrity }
}
