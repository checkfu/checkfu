import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { integrityOf } from "./Build.ts"

export const releasedClients = [
	{
		name: "checkfu",
		version: "0.0.2",
		file: "checkfu-0.0.2.tgz",
		url: "https://registry.npmjs.org/checkfu/-/checkfu-0.0.2.tgz",
		integrity:
			"sha512-9zWv7sjuYEopTe86T5J6hs0CxO9k3IEa7YP92bSEefUqRr8b4jeWmemeYKOJPbS/WHmbeAnQNU6bNe6oQ4h+Dw==",
	},
	{
		name: "@checkfu/sdk",
		version: "0.0.1",
		file: "checkfu-sdk-0.0.1.tgz",
		url: "https://registry.npmjs.org/@checkfu/sdk/-/sdk-0.0.1.tgz",
		integrity:
			"sha512-/KVfSqxmJ/X8raWLOZ0JnyvNZjzoiJwahSl0GXBxxt5KMud1dqB/I4ajIpnWdFZGTv76ial8ymENY6Dv6gejiQ==",
	},
] as const

const download = async (release: (typeof releasedClients)[number]) => {
	const response = await fetch(release.url, {
		redirect: "error",
		signal: AbortSignal.timeout(20_000),
	})
	if (!response.ok) {
		throw new Error(`Cannot download ${release.name}@${release.version}: HTTP ${response.status}`)
	}
	return new Uint8Array(await response.arrayBuffer())
}

export const fetchReleasedClients = async (
	directory: string,
	archiveDirectory = process.env["CHECKFU_RELEASED_CLIENTS_DIR"],
) => {
	const cohort = await Promise.all(
		releasedClients.map(async (release) => {
			const bytes =
				archiveDirectory === undefined
					? await download(release)
					: await readFile(join(archiveDirectory, release.file))
			if (integrityOf(bytes) !== release.integrity) {
				throw new Error(`Integrity mismatch for ${release.name}@${release.version}`)
			}
			return { file: release.file, bytes }
		}),
	)
	await mkdir(directory, { recursive: true })
	return Promise.all(
		cohort.map(async ({ file, bytes }) => {
			const path = join(directory, file)
			await writeFile(path, bytes, { flag: "wx" })
			return path
		}),
	)
}
