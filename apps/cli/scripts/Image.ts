import { createHash } from "node:crypto"
import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/** Include every build-context file: image changes follow source changes, independently of npm. */
export const sandboxImageTag = async (directory: string): Promise<string> => {
	const entries = await readdir(directory, { recursive: true, withFileTypes: true })
	const files: Array<string> = []
	for (const entry of entries) {
		if (entry.isSymbolicLink()) {
			throw new Error("Sandbox build context must not contain symbolic links.")
		}
		if (entry.isFile()) {
			files.push(
				join(entry.parentPath, entry.name)
					.slice(directory.length + 1)
					.replaceAll("\\", "/"),
			)
		}
	}
	const hash = createHash("sha256")
	for (const name of files.sort()) {
		hash
			.update(`${name}\0`)
			.update(await readFile(join(directory, name)))
			.update("\0")
	}
	return `sha256-${hash.digest("hex")}`
}

const checkoutRoot = fileURLToPath(new URL("../../../", import.meta.url))
const workspaceImage = fileURLToPath(new URL("../../api/src/Sandbox/image", import.meta.url))

export const workspaceImageTag = () => sandboxImageTag(workspaceImage)

export const nativeImageTag = async () => {
	const [{ hashDockerBuildInputs }, BunServices, Effect] = await Promise.all([
		import("@alchemy.run/docker/BuildHash"),
		import("@effect/platform-bun/BunServices"),
		import("effect/Effect"),
	])
	return hashDockerBuildInputs(
		{
			context: checkoutRoot,
			dockerfile: "packages/native-harness/Dockerfile",
			platform: "linux/amd64",
		},
		"effective",
		{ excludeNames: [".git", "node_modules"] },
	).pipe(
		Effect.map((hash) => `sha256-${createHash("sha256").update(hash).digest("hex")}`),
		Effect.provide(BunServices.layer),
		Effect.runPromise,
	)
}

if (import.meta.main) {
	const tag = process.argv[2] === "--native" ? await nativeImageTag() : await workspaceImageTag()
	process.stdout.write(`${tag}\n`)
}
