import { spawn } from "node:child_process"
import { createReadStream } from "node:fs"
import { resolve } from "node:path"
import * as Effect from "effect/Effect"
import { nativeImageProps } from "../../src/Harness/Native/NativeContainer.ts"
import { sandboxMachineProps } from "../../src/Sandbox/CloudflareSandboxes.do.ts"

// A full Alchemy stack's harness Workers build the session machine images before they serve, so
// the first stack on a runner with an empty Docker cache ran both cold builds inside its startup
// timeout. Built once here, every stack's build is a cache hit. The flags match Alchemy's own
// local build so the cache keys agree.
const build = (name: string, context: string, dockerfile: string) =>
	new Promise<void>((done, fail) => {
		const platform =
			process.env["ALCHEMY_LOCAL_CONTAINER_PLATFORM"] === "host"
				? []
				: ["--platform", "linux/amd64"]
		const child = spawn(
			"docker",
			[
				"build",
				"--load",
				"-t",
				`checkfu-machines/${name}:prebuilt`,
				...platform,
				"--provenance=false",
				"-f",
				"-",
				context,
			],
			{ stdio: ["pipe", "ignore", "pipe"] },
		)
		let stderr = ""
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString("utf8")).slice(-4000)
		})
		child.once("error", fail)
		// A daemon that refuses the build closes stdin early; the exit code reports it.
		child.stdin.once("error", () => undefined)
		child.once("close", (code) =>
			code === 0
				? done()
				: fail(new Error(`docker build of ${dockerfile} exited with ${String(code)}\n${stderr}`)),
		)
		createReadStream(resolve(context, dockerfile)).once("error", fail).pipe(child.stdin)
	})

const imageBuild = (
	name: string,
	props: { readonly context?: string; readonly dockerfile?: string },
) =>
	props.context === undefined ? [] : [build(name, props.context, props.dockerfile ?? "Dockerfile")]

export const buildMachineImages = async () => {
	const [native, sandbox] = await Promise.all([
		Effect.runPromise(nativeImageProps),
		Effect.runPromise(sandboxMachineProps),
	])
	await Promise.all([...imageBuild("native", native), ...imageBuild("sandbox", sandbox)])
}

// CI runners start with an empty Docker cache. A local daemon usually holds the images already.
export default async () => {
	if (process.env["GITHUB_ACTIONS"] === "true") {
		await buildMachineImages()
	}
}
