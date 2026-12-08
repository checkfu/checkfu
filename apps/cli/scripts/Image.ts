import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { sandboxImageTag, workspaceImageTag } from "../src/SelfHosted/SandboxImage.ts"

const nativeImage = async () =>
	(await import("@checkfu/harnesses/container-image")).harnessContainerImage()

export const nativeImageTag = async (context?: string) => {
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
		nativeImage(),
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
			const hash = createHash("sha256").update("checkfu-native/linux-amd64\0")
			for (const entry of entries) {
				if (entry.type === "Directory" || !selection.includes(entry.path)) {
					continue
				}
				if (entry.type !== "File") {
					throw new Error(`Unsupported native build context entry: ${entry.path}`)
				}
				const bytes = await readFile(join(selection.context, entry.path))
				hash.update(`${entry.path}\0${bytes.byteLength}\0`).update(bytes)
			}
			return `sha256-${hash.digest("hex")}`
		})
	}).pipe(Effect.provide(BunServices.layer), Effect.runPromise)
}

const colocatedDirectory = fileURLToPath(
	new URL("../../api/src/Sandbox/colocated", import.meta.url),
)

export const colocatedImageTag = async (nativeContext?: string, directory = colocatedDirectory) => {
	const [nativeTag, layerTag] = await Promise.all([
		nativeImageTag(nativeContext),
		sandboxImageTag(directory),
	])
	const hash = createHash("sha256")
		.update("checkfu-colocated/linux-amd64\0")
		.update(`${nativeTag}\0`)
		.update(`${layerTag}\0`)
		.digest("hex")
	return `sha256-${hash}`
}

if (import.meta.main) {
	const mode = process.argv[2]
	const value =
		mode === "--native-context"
			? JSON.stringify(await nativeImage())
			: mode === "--native"
				? await nativeImageTag()
				: mode === "--colocated"
					? await colocatedImageTag()
					: await workspaceImageTag()
	process.stdout.write(`${value}\n`)
}
