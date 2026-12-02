import { spawn } from "node:child_process"
import { createReadStream } from "node:fs"
import { resolve } from "node:path"
import * as Effect from "effect/Effect"
import { nativeImageProps } from "../../../api/src/Harness/Native/NativeContainer.ts"
import { sandboxMachineProps } from "../../../api/src/Sandbox/CloudflareSandboxes.do.ts"

// Each browser journey starts its own Alchemy stack, whose harness Workers build the session
// machine images before they serve. Parallel journeys used to run those cold builds inside their
// timeouts; built once here, every stack's build is a cache hit. The flags match Alchemy's own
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
				`checkfu-journeys/${name}:prebuilt`,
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

export default async () => {
	if (process.env["CHECKFU_REQUIRE_BROWSER"] !== "1") {
		return
	}
	const [native, sandbox] = await Promise.all([
		Effect.runPromise(nativeImageProps),
		Effect.runPromise(sandboxMachineProps),
	])
	await Promise.all([...imageBuild("native", native), ...imageBuild("sandbox", sandbox)])
}
