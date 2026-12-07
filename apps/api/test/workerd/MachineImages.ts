import { spawn } from "node:child_process"
import { createReadStream } from "node:fs"
import { resolve } from "node:path"
import * as Effect from "effect/Effect"
import { nativeImageProps } from "../../src/Harness/Native/NativeContainer.ts"
import { sandboxMachineProps } from "../../src/Sandbox/CloudflareSandboxes.do.ts"

// The GitHub Actions cache keeps every layer between runs, so only a change to an image's inputs
// builds cold. The workflow's setup exposes the cache service to this process. Layer compression
// is not reproducible, so parallel jobs that each build cold would each upload their own copy of
// every layer; only the job the workflow names writes.
const actionsCache = (name: string) =>
	process.env["ACTIONS_RUNTIME_TOKEN"] === undefined ||
	process.env["ACTIONS_RESULTS_URL"] === undefined
		? []
		: [
				"--cache-from",
				`type=gha,version=2,scope=machine-${name}`,
				...(process.env["CHECKFU_MACHINE_CACHE_WRITE"] === "true"
					? ["--cache-to", `type=gha,version=2,scope=machine-${name},mode=max,ignore-error=true`]
					: []),
			]

// Plain progress names each step once (`#7 [stage-1 2/8] RUN ...`) and then reports
// `#7 CACHED` or `#7 DONE 12.3s`.
const progress = () => {
	const steps = new Map<string, string>()
	const cached = new Set<string>()
	let slowest: { readonly name: string; readonly seconds: number } | undefined
	let partial = ""
	const line = (text: string) => {
		const step = /^#(\d+) (\[(?!internal\])[^\]]+\] .*)$/.exec(text)
		if (step?.[1] !== undefined && step[2] !== undefined && !steps.has(step[1])) {
			steps.set(step[1], step[2])
			return
		}
		const hit = /^#(\d+) CACHED$/.exec(text)
		if (hit?.[1] !== undefined) {
			cached.add(hit[1])
			return
		}
		const done = /^#(\d+) DONE (\d+(?:\.\d+)?)s$/.exec(text)
		const name = done?.[1] === undefined ? undefined : steps.get(done[1])
		const seconds = Number(done?.[2])
		if (name !== undefined && (slowest === undefined || seconds > slowest.seconds)) {
			slowest = { name, seconds }
		}
	}
	return {
		write: (chunk: string) => {
			const lines = (partial + chunk).split("\n")
			partial = lines.pop() ?? ""
			for (const text of lines) {
				line(text.trimEnd())
			}
		},
		summary: () => {
			line(partial.trimEnd())
			const hits = [...steps.keys()].filter((id) => cached.has(id)).length
			const slow =
				slowest === undefined
					? ""
					: `, slowest step ${slowest.seconds.toFixed(1)}s ${slowest.name.slice(0, 100)}`
			return `${String(hits)}/${String(steps.size)} steps cached${slow}`
		},
	}
}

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
		const cache = actionsCache(name)
		const started = performance.now()
		const steps = progress()
		const elapsed = () => `${((performance.now() - started) / 1000).toFixed(1)}s`
		process.stdout.write(
			`machine image ${name}: build started (${cache.length === 0 ? "local cache only" : `actions cache scope machine-${name}`})\n`,
		)
		const child = spawn(
			"docker",
			[
				"build",
				"--load",
				"-t",
				`checkfu-machines/${name}:prebuilt`,
				...platform,
				"--provenance=false",
				"--progress=plain",
				...cache,
				"-f",
				"-",
				context,
			],
			{ stdio: ["pipe", "ignore", "pipe"] },
		)
		let stderr = ""
		child.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8")
			steps.write(text)
			stderr = (stderr + text).slice(-4000)
		})
		child.once("error", fail)
		// A daemon that refuses the build closes stdin early; the exit code reports it.
		child.stdin.once("error", () => undefined)
		child.once("close", (code) => {
			process.stdout.write(
				`machine image ${name}: ${code === 0 ? "built" : `failed (exit ${String(code)})`} in ${elapsed()}, ${steps.summary()}\n`,
			)
			if (code === 0) {
				done()
			} else {
				fail(new Error(`docker build of ${dockerfile} exited with ${String(code)}\n${stderr}`))
			}
		})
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
