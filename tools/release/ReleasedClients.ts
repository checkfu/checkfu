import { mkdir, writeFile } from "node:fs/promises"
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

export const fetchReleasedClients = async (directory: string) => {
	await mkdir(directory, { recursive: true })
	return Promise.all(
		releasedClients.map(async (release) => {
			const response = await fetch(release.url, {
				redirect: "error",
				signal: AbortSignal.timeout(20_000),
			})
			if (!response.ok) {
				throw new Error(
					`Cannot download ${release.name}@${release.version}: HTTP ${response.status}`,
				)
			}
			const bytes = new Uint8Array(await response.arrayBuffer())
			if (integrityOf(bytes) !== release.integrity) {
				throw new Error(`Integrity mismatch for ${release.name}@${release.version}`)
			}
			const path = join(directory, release.file)
			await writeFile(path, bytes, { flag: "wx" })
			return path
		}),
	)
}
