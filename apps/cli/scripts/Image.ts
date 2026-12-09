import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

const unifiedSandboxImage = async () =>
	(await import("@checkfu/harnesses/container-image")).sandboxContainerImage()

export const unifiedSandboxImageTag = async (context?: string) => {
	const [
		{ selectDockerBuildContext },
		{ listFileSystemDirectory, walkIgnoring },
		BunServices,
		Effect,
		image,
	] = await Promise.all([
		import("@alchemy.run/docker/BuildHash"),
		import("alchemy/Util/Ignore"),
		import("@effect/platform-bun/BunServices"),
		import("effect/Effect"),
		unifiedSandboxImage(),
	])
	return Effect.gen(function* () {
		const selection = yield* selectDockerBuildContext({
			context: context ?? image.context,
			dockerfile: image.dockerfile,
		})
		const list = yield* listFileSystemDirectory(selection.context)
		const entries = yield* walkIgnoring({
			list: (directory) =>
				list(directory).pipe(
					Effect.map((children) =>
						children.filter(({ name }) => ![".git", ".alchemy", "node_modules"].includes(name)),
					),
				),
			...(selection.rules === undefined ? {} : { rules: selection.rules }),
			force: selection.force,
		})
		return yield* Effect.promise(async () => {
			// Managed archives and Git checkouts use different modes for the same source.
			// This image consumes regular source files by content.
			const hash = createHash("sha256").update("checkfu-sandbox/linux-amd64\0")
			for (const entry of entries) {
				if (entry.type === "Directory" || !selection.includes(entry.path)) {
					continue
				}
				if (entry.type !== "File") {
					throw new Error(`Unsupported sandbox build context entry: ${entry.path}`)
				}
				const bytes = await readFile(join(selection.context, entry.path))
				hash.update(`${entry.path}\0${bytes.byteLength}\0`).update(bytes)
			}
			return `sha256-${hash.digest("hex")}`
		})
	}).pipe(Effect.provide(BunServices.layer), Effect.runPromise)
}

if (import.meta.main) {
	const mode = process.argv[2]
	const value =
		mode === "--context"
			? JSON.stringify(await unifiedSandboxImage())
			: await unifiedSandboxImageTag()
	process.stdout.write(`${value}\n`)
}
