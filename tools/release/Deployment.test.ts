import { execFile } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import { packTar } from "modern-tar"
import { expect, it } from "vitest"
import { makeGithubDistribution } from "../../apps/cli/src/Deployment/Distribution.ts"
import {
	installDependencies,
	managedEnvironment,
	prepareManaged,
} from "../../apps/cli/src/Deployment/Managed.ts"
import { repoRoot } from "./Build.ts"

const execute = promisify(execFile)
// A timeout names the last phase that started.
const phase = (started: number, name: string) =>
	process.stdout.write(
		`[deployment +${((performance.now() - started) / 1000).toFixed(1)}s] ${name}\n`,
	)
// Nothing listens on the discard port, so a registry request through it is refused at once.
const NO_NETWORK = "http://127.0.0.1:9"

it.skipIf(process.platform === "win32")(
	"installs the real deployment runtime and frozen server outside the checkout, then enforces the shipped baseline without system Bun or Git",
	async () => {
		const started = performance.now()
		const directory = await mkdtemp(join(tmpdir(), "checkfu-real-deployment-"))
		try {
			// Only version-controlled files; never the developer's .env, auth, node_modules, or caches.
			const { stdout } = await execute("git", ["ls-files", "-z"], {
				cwd: repoRoot,
				maxBuffer: 1024 * 1024,
			})
			const entries = []
			for (const name of stdout.split("\0").filter(Boolean)) {
				const body = new Uint8Array(await readFile(join(repoRoot, name)))
				entries.push({
					header: { name: `checkfu/${name}`, type: "file" as const, size: body.length },
					body,
				})
			}
			const archive = gzipSync(await packTar(entries))
			// A cold install fetched every package from the registry and sometimes stalled past
			// this test's limit. The frozen server installs from the checkout's package cache
			// with the registry refused, so a missing package fails at once instead of hanging.
			const cache = (await execute("bun", ["pm", "cache"], { cwd: repoRoot })).stdout.trim()
			const path = join(directory, "path")
			const home = join(directory, "home")
			await mkdir(path)
			await mkdir(home)
			await symlink(process.env["CHECKFU_TEST_NODE"] ?? process.execPath, join(path, "node"))
			// Dependency install and all subsequent commands see no system Bun, Git, Docker or npm.
			const env = managedEnvironment({
				PATH: path,
				HOME: home,
				CI: "1",
				CHECKFU_MANAGED_DEPLOYMENT: "1",
			})
			const github = makeGithubDistribution()
			const installed = await prepareManaged(
				directory,
				{ operation: "deploy", stage: "staging", edge: true },
				{
					distribution: {
						...github,
						latest: async () => "a".repeat(40),
						source: async () => archive,
						download: (url, signal) => {
							phase(started, `downloading ${url}`)
							return github.download(url, signal)
						},
					},
					target: `${process.platform}-${process.arch}`,
					env,
					install: (runtime, root, installEnv, signal, force) => {
						phase(started, "installing dependencies in the frozen server")
						return installDependencies(
							runtime,
							root,
							{
								...installEnv,
								BUN_INSTALL_CACHE_DIR: cache,
								HTTP_PROXY: NO_NETWORK,
								HTTPS_PROXY: NO_NETWORK,
							},
							signal,
							force,
						)
					},
					announce: (message) => phase(started, message),
				},
				new AbortController().signal,
			)
			expect(installed.root.startsWith(repoRoot)).toBe(false)
			phase(started, "starting the runtime")
			const runtime = await execute(installed.runtime, ["--version"], {
				env,
				cwd: home,
				timeout: 10_000,
			})
			expect(runtime.stdout.trim()).toBe(
				JSON.parse(await readFile(join(repoRoot, "checkfu.deployment.json"), "utf8")).runtime
					.version,
			)
			phase(started, "building apps/app with the runtime")
			await execute(
				installed.runtime,
				["--no-env-file", "run", "--bun", "--cwd", "apps/app", "build"],
				{
					cwd: installed.root,
					env: installed.environment,
					timeout: 60_000,
					maxBuffer: 4 * 1024 * 1024,
				},
			)
			const check = () =>
				execute(installed.runtime, ["--no-env-file", "apps/api/test/persisted/main.ts", "check"], {
					cwd: installed.root,
					env,
					timeout: 30_000,
					maxBuffer: 1024 * 1024,
				})
			phase(started, "checking the shipped baseline")
			await check()
			const baseline = join(installed.root, "apps/api/test/persisted/Persisted.lock.json")
			await writeFile(baseline, `${await readFile(baseline, "utf8")}\n`)
			await expect(check()).rejects.toMatchObject({
				code: 1,
				stderr: expect.stringContaining("uncommitted changes"),
			})
			phase(started, "selecting the stage")
			// An update repairs the immutable source cache while retaining the user's deployment directory.
			await mkdir(installed.dataRoot, { recursive: true, mode: 0o700 })
			await installed.select()
			await writeFile(join(installed.dataRoot, ".env"), "CHECKFU_API_KEY=stable", { mode: 0o600 })
			expect(await readFile(join(installed.root, ".checkfu/source.json"), "utf8")).toContain(
				"baseline_sha256",
			)
			expect(dirname(installed.runtime)).not.toBe(path)
		} finally {
			phase(started, "removing the installed deployment")
			await rm(directory, { recursive: true, force: true })
		}
	},
	180_000,
)
