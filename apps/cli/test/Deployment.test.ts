import { unifiedSandboxImageTag } from "../scripts/Image.ts"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
	chmod,
	link,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rename,
	rm,
	stat,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { packTar } from "modern-tar"
import { afterEach, describe, expect, it } from "vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as ConfigProvider from "effect/ConfigProvider"
import {
	REVISION,
	extract,
	installRuntime,
	makeGithubDistribution,
} from "../src/Deployment/Distribution.ts"
import type { Distribution } from "../src/Deployment/Distribution.ts"
import {
	acquireOperation,
	installDependencies,
	managedEnvironment,
	prepareManaged,
	makeManagedResolver,
} from "../src/Deployment/Managed.ts"
import {
	DEPLOY_SOURCE_REVISION,
	beginApply,
	confirmApply,
	confirmReadiness,
	readRevisions,
	readVerified,
} from "../src/Deployment/Revision.ts"
import { decodeRelease, sha256Digest } from "../src/Deployment/Release.ts"
import type { DeploymentRelease } from "../src/Deployment/Release.ts"

const first = "a".repeat(40)
const second = "b".repeat(40)
const image = (revision: string) =>
	`registry.cloudflare.com/${"a".repeat(32)}/checkfu-sandbox@sha256:${revision.slice(0, 1).repeat(64)}`
const source = (revision: string) => ({ revision, image: image(revision) })
const applyRevision = async (installed: Awaited<ReturnType<typeof prepareManaged>>) => {
	await installed.select()
	await beginApply(installed.dataRoot, source(installed.revision))
	await confirmApply(installed.dataRoot, source(installed.revision))
	if (installed.release !== undefined) {
		await confirmReadiness(installed.dataRoot, installed.revision)
	}
}
const signal = () => new AbortController().signal
const directories: Array<string> = []
const temporary = async () => {
	const root = await mkdtemp(join(tmpdir(), "checkfu-deployment-"))
	directories.push(root)
	return root
}
afterEach(async () => {
	for (const root of directories.splice(0)) {
		await rm(root, { recursive: true, force: true })
	}
})

const archive = async (files: Record<string, string>) =>
	gzipSync(
		await packTar(
			Object.entries(files).map(([name, body]) => ({
				header: { name: `package/${name}`, type: "file" as const, size: Buffer.byteLength(body) },
				body,
			})),
		),
	)

it("selects the published unified sandbox image from a managed source archive", async () => {
	const checkout = await temporary()
	const extracted = await temporary()
	const dockerfile = "harness/container/Sandbox.Dockerfile"
	const runtime = "harness/container/src/Serve.ts"
	const files = {
		"harness/.dockerignore": "**\n!container/Sandbox.Dockerfile\n!container/src/**\n",
		[dockerfile]: "FROM scratch\nCOPY . .\n",
		[runtime]: 'console.log("engine")\n',
		"README.md": "Ignored documentation.\n",
	}
	await mkdir(join(checkout, "harness/container/src"), {
		recursive: true,
		mode: 0o755,
	})
	for (const [path, body] of Object.entries(files)) {
		await writeFile(join(checkout, path), body, { mode: 0o644 })
	}
	await extract(await archive(files), extracted)
	const published = await unifiedSandboxImageTag(join(checkout, "harness"))
	expect(published).toMatch(/^sha256-[0-9a-f]{64}$/u)
	expect(await unifiedSandboxImageTag(join(extracted, "harness"))).toBe(published)
	await writeFile(join(extracted, "README.md"), "Different documentation.\n")
	expect(await unifiedSandboxImageTag(join(extracted, "harness"))).toBe(published)
	await writeFile(join(extracted, runtime), 'console.log("next engine")\n')
	expect(await unifiedSandboxImageTag(join(extracted, "harness"))).not.toBe(published)
})

const fixture = async (protocol = 3, qualified = false) => {
	const runtime = await archive({ "bin/bun": "verified runtime" })
	const runtimeSpec = {
		version: "1.4.2",
		targets: {
			"darwin-arm64": {
				url: "https://registry.npmjs.org/@oven/runtime.tgz",
				integrity: `sha512-${createHash("sha512").update(runtime).digest("base64")}`,
			},
		},
	}
	const source = await archive({
		"checkfu.deployment.json": JSON.stringify({
			protocol,
			...(qualified ? { qualified_deployment: true } : {}),
			runtime: runtimeSpec,
		}),
		"alchemy.run.ts": "export default 'production stack'",
		"bun.lock": "frozen dependencies",
		"apps/api/test/persisted/Persisted.lock.json": "shipped baseline",
	})
	const forced: Array<boolean> = []
	const calls: Array<string> = []
	let revision = first
	const distribution: Distribution = {
		latest: async () => {
			calls.push("latest")
			return revision
		},
		source: async (sha) => {
			calls.push(`source:${sha}`)
			return source
		},
		download: async () => {
			calls.push("runtime")
			return runtime
		},
	}
	return {
		calls,
		forced,
		source,
		runtimeSpec,
		distribution,
		next: (next = second) => {
			revision = next
		},
		options: {
			distribution,
			target: "darwin-arm64",
			env: {},
			announce: () => {},
			install: async (
				_runtime: string,
				root: string,
				_env: NodeJS.ProcessEnv,
				_signal: AbortSignal,
				force = false,
			) => {
				calls.push("install")
				forced.push(force)
				const bin = join(root, "node_modules", "alchemy", "bin")
				await mkdir(bin, { recursive: true })
				await writeFile(join(bin, "cli.js"), "")
			},
		},
	}
}

describe("managed deployment lifecycle", () => {
	it("checks the immutable published manifest before using its release", async () => {
		const tag = "v1.2.3"
		const digest = `sha256:${"a".repeat(64)}`
		const artifact = {
			version: "1.2.3",
			filename: "checkfu-1.2.3.tgz",
			integrity: `sha512-${"A".repeat(86)}==`,
		}
		const manifest = {
			version: 1,
			tag,
			revision: first,
			source_digest: digest,
			storage_lock_digest: digest,
			workspace_image: digest,
			native_image: digest,
			cli: artifact,
			sdk: { ...artifact, filename: "checkfu-sdk-1.2.3.tgz" },
			upgrade_from: [],
			rollback_to: [],
		}
		const body = JSON.stringify(manifest)
		let immutable = false
		let asset = body
		const distribution = makeGithubDistribution(async (input, init) => {
			const authorization = new Headers(init?.headers).get("Authorization")
			if (String(input).endsWith("/releases/latest")) {
				expect(String(input)).toBe("https://api.github.com/repos/checkfu/checkfu/releases/latest")
				expect(authorization).toBe("Bearer fixture-release-reader")
				expect(init?.redirect).toBe("error")
				return Response.json({
					tag_name: tag,
					immutable,
					draft: false,
					prerelease: false,
					assets: [{ name: "checkfu-release.json", digest: sha256Digest(Buffer.from(body)) }],
				})
			}
			expect(authorization).toBeNull()
			return new Response(asset)
		}, "fixture-release-reader")
		await expect(distribution.release?.(undefined, signal())).rejects.toThrow()
		immutable = true
		await expect(distribution.release?.(undefined, signal())).resolves.toEqual(manifest)
		asset = `${body}\n`
		await expect(distribution.release?.(undefined, signal())).rejects.toThrow(
			"failed its integrity check",
		)
		expect(() => decodeRelease(JSON.stringify({ ...manifest, version: 2 }))).toThrow(
			"This release needs a newer Checkfu CLI: run `npx checkfu@latest deploy`",
		)
	})

	it("pins qualified releases, retries readiness without reapplying, and allows only a verified rollback", async () => {
		const directory = await temporary()
		const f = await fixture(3, true)
		const release = (tag: string, revision: string): DeploymentRelease => ({
			version: 1,
			tag,
			revision,
			source_digest: sha256Digest(f.source),
			storage_lock_digest: sha256Digest(Buffer.from("shipped baseline")),
			workspace_image: `sha256:${revision[0]!.repeat(64)}`,
			native_image: `sha256:${"d".repeat(64)}`,
			cli: { version: "1", filename: "checkfu-1.tgz", integrity: `sha512-${"A".repeat(86)}==` },
			sdk: { version: "1", filename: "checkfu-sdk-1.tgz", integrity: `sha512-${"B".repeat(86)}==` },
			upgrade_from: [],
			rollback_to: [],
		})
		const prior = release("v1.0.0", first)
		let candidate = release("v1.1.0", second)
		let latest = prior
		let selections = 0
		const said: Array<string> = []
		const options = {
			...f.options,
			announce: (line: string) => {
				said.push(line)
			},
			distribution: {
				...f.distribution,
				release: async (tag: string | undefined) => {
					selections++
					return tag === prior.tag ? prior : tag === candidate.tag ? candidate : latest
				},
				download: (url: string, signal: AbortSignal) =>
					url.endsWith("checkfu-source.tar.gz")
						? Promise.resolve(f.source)
						: f.distribution.download(url, signal),
			},
		}
		const select = (release?: string, rollback = false) =>
			prepareManaged(
				directory,
				{
					operation: "deploy",
					...(release === undefined ? {} : { release }),
					...(rollback ? { rollback } : {}),
				},
				options,
				signal(),
			)
		const installed = await select()
		expect(said).toContain("This stage has no release yet; the latest release is v1.0.0.")
		expect(installed.rollbackTo).toEqual({
			unavailable: "this stage has no earlier verified release",
		})
		await installed.select()
		await beginApply(installed.dataRoot, source(first))
		await confirmApply(installed.dataRoot, source(first))
		await rename(installed.root, join(directory, "old-source-cache"))
		latest = candidate
		await expect(select(candidate.tag)).rejects.toThrow("Finish verifying the recorded deployment")
		const pending = await select()
		expect(pending).toMatchObject({
			revision: first,
			verifyOnly: true,
			rollbackTo: {
				unavailable: "this run re-checked an earlier apply instead of applying a release",
			},
		})
		expect(selections).toBe(1)
		await pending.verify()
		await expect(select()).rejects.toThrow("has no verified upgrade")
		candidate = { ...candidate, upgrade_from: [first] }
		const warning =
			"No verified rollback from v1.1.0 to v1.0.0. This upgrade does not create a data restore point."
		expect(said).not.toContain(warning)
		const unprotected = await select(candidate.tag)
		expect(unprotected.rollbackTo).toHaveProperty("unavailable")
		expect(said).toContain(warning)
		candidate = { ...candidate, rollback_to: [first] }
		latest = candidate
		said.length = 0
		const next = await select()
		expect(said).toContain("This stage is on v1.0.0; the latest release is v1.1.0.")
		expect(said).not.toContain(warning)
		expect(next.rollbackTo).toEqual({ tag: prior.tag })
		await applyRevision(next)
		await expect(readVerified(next.dataRoot)).resolves.toEqual({
			current: source(second),
			previous: source(first),
		})
		await expect(select(prior.tag)).rejects.toThrow("has no verified upgrade")
		const rollback = await select(prior.tag, true)
		expect(said).toContain("Rolling back server code only. Stored data stays at its current state.")
		expect(rollback).toMatchObject({ revision: first, rollbackTo: undefined })
		await beginApply(rollback.dataRoot, source(first))
		await confirmApply(rollback.dataRoot, source(first))
		await expect(select(prior.tag, true)).resolves.toMatchObject({
			revision: first,
			verifyOnly: true,
		})
	})
	it("explains an incompatible server protocol before downloading or executing its runtime", async () => {
		const directory = await temporary()
		const f = await fixture()
		const source = await archive({
			"checkfu.deployment.json": JSON.stringify({ protocol: 2, runtime: f.runtimeSpec }),
			"alchemy.run.ts": "",
			"bun.lock": "",
		})
		await expect(
			prepareManaged(
				directory,
				{ operation: "deploy" },
				{
					...f.options,
					distribution: { ...f.distribution, source: async () => source },
				},
				signal(),
			),
		).rejects.toThrow("Build and install the CLI package from a current Checkfu checkout")
		expect(f.calls).toEqual(["latest"])
	})
	it.each(["success", "failure", "interrupt"])(
		"preserves %s when lock cleanup fails",
		async (outcome) => {
			const directory = await temporary()
			const f = await fixture()
			const messages: Array<string> = []
			const resolver = makeManagedResolver({
				...f.options,
				announce: (line) => messages.push(line),
			})
			const lock = join(directory, "deploy", "operation.lock")
			const operation = Effect.gen(function* () {
				yield* resolver({ operation: "deploy" })
				yield* Effect.promise(async () => {
					await rename(lock, lock + ".original")
					if (outcome === "success") {
						await writeFile(lock, "replacement")
					}
				})
				if (outcome === "interrupt") {
					return yield* Effect.interrupt
				}
				if (outcome === "failure") {
					return yield* Effect.fail("original")
				}
				return "finished"
			})
			const exit = await Effect.runPromiseExit(
				operation.pipe(
					Effect.scoped,
					Effect.provide([
						NodeServices.layer,
						ConfigProvider.layer(ConfigProvider.fromUnknown({ CHECKFU_CONFIG_DIR: directory })),
					]),
				),
			)
			if (outcome === "interrupt") {
				expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
			} else {
				expect(exit).toEqual(
					outcome === "success" ? Exit.succeed("finished") : Exit.fail("original"),
				)
			}
			expect(messages.filter((line) => line.includes("operation.lock"))).toHaveLength(1)
			expect(f.calls.filter((call) => call === "install")).toHaveLength(1)
			if (outcome === "success") {
				expect(await readFile(lock, "utf8")).toBe("replacement")
			}
		},
	)

	it("holds the operation lock until cancellation has finished asynchronous cleanup", async () => {
		const directory = await temporary()
		const f = await fixture()
		const started = Promise.withResolvers<void>()
		const aborted = Promise.withResolvers<void>()
		const cleanup = Promise.withResolvers<void>()
		let cleaned = false
		const resolver = makeManagedResolver({
			...f.options,
			distribution: {
				...f.distribution,
				source: async (_revision, signal) => {
					started.resolve()
					try {
						await new Promise<void>((_resolve, reject) => {
							signal.addEventListener(
								"abort",
								() => {
									aborted.resolve()
									reject(new Error("cancelled"))
								},
								{ once: true },
							)
						})
						return f.source
					} finally {
						await cleanup.promise
						cleaned = true
					}
				},
			},
		})
		const fiber = Effect.runFork(
			resolver({ operation: "deploy" }).pipe(
				Effect.scoped,
				Effect.provide([
					NodeServices.layer,
					ConfigProvider.layer(ConfigProvider.fromUnknown({ CHECKFU_CONFIG_DIR: directory })),
				]),
			),
		)
		await started.promise
		const completion = Effect.runPromise(Fiber.interrupt(fiber))
		try {
			await aborted.promise
			const state = await Promise.race([
				completion.then(() => "released"),
				new Promise<string>((resolve) => {
					setTimeout(() => resolve("held"), 100)
				}),
			])
			expect(state).toBe("held")
			await expect(acquireOperation(join(directory, "deploy"))).rejects.toThrow(
				"Another Checkfu deployment operation",
			)
		} finally {
			cleanup.resolve()
			await completion
		}
		expect(cleaned).toBe(true)
		await (
			await acquireOperation(join(directory, "deploy"))
		)()
	})
	it("resolves main on every deploy and preserves stage data across upgrades and reinstalls", async () => {
		const directory = await temporary()
		const f = await fixture()
		const installed = await prepareManaged(
			directory,
			{ operation: "deploy", stage: "staging" },
			f.options,
			signal(),
		)
		await applyRevision(installed)
		await writeFile(
			join(installed.dataRoot, ".env"),
			"CHECKFU_API_KEY=stable\nOPENAI_API_KEY=private",
			{ mode: 0o600 },
		)
		await writeFile(join(installed.dataRoot, "domain-data"), "must survive")
		const repeated = await prepareManaged(directory, { operation: "deploy" }, f.options, signal())
		expect(repeated.root).toBe(installed.root)
		expect(repeated.stage).toBe("staging")
		expect(f.calls).toEqual(["latest", `source:${first}`, "runtime", "install", "latest"])
		f.next()
		const updated = await prepareManaged(directory, { operation: "deploy" }, f.options, signal())
		expect(updated.root).not.toBe(installed.root)
		expect(updated.dataRoot).toBe(installed.dataRoot)
		await updated.select()
		const refused = await prepareManaged(
			directory,
			{ operation: "destroy", stage: "staging" },
			f.options,
			signal(),
		)
		expect(refused).toMatchObject(source(first))
		await applyRevision(updated)
		await expect(readFile(join(updated.dataRoot, ".env"), "utf8")).resolves.toContain(
			"CHECKFU_API_KEY=stable",
		)
		await expect(readFile(join(updated.dataRoot, "domain-data"), "utf8")).resolves.toBe(
			"must survive",
		)
		const lastCalls = f.calls.slice()
		const destroy = await prepareManaged(
			directory,
			{ operation: "destroy", stage: "staging" },
			f.options,
			signal(),
		)
		expect(destroy).toMatchObject(source(second))
		expect(f.calls).toEqual(lastCalls)
		expect((await stat(join(directory, "deploy", "active.json"))).mode & 0o777).toBe(0o600)
		await writeFile(join(updated.root, "alchemy.run.ts"), "tampered")
		await prepareManaged(directory, { operation: "deploy" }, f.options, signal())
		expect(f.calls.filter((call) => call === `source:${second}`)).toHaveLength(2)
		await expect(readFile(join(updated.dataRoot, "domain-data"), "utf8")).resolves.toBe(
			"must survive",
		)
	})

	it("isolates stages and refuses unknown or implicit destruction before downloads", async () => {
		const directory = await temporary()
		const f = await fixture()
		for (const request of [
			{ operation: "destroy" as const },
			{ operation: "destroy" as const, stage: "other" },
		]) {
			await expect(prepareManaged(directory, request, f.options, signal())).rejects.toThrow(
				/Name the stage|no record/,
			)
		}
		expect(f.calls).toEqual([])
		const live = await prepareManaged(
			directory,
			{ operation: "deploy", stage: "live" },
			f.options,
			signal(),
		)
		const staging = await prepareManaged(
			directory,
			{ operation: "deploy", stage: "staging" },
			f.options,
			signal(),
		)
		expect(live.dataRoot).not.toBe(staging.dataRoot)
		expect(live.root).toBe(staging.root)
		await expect(
			prepareManaged(directory, { operation: "deploy", stage: "../live" }, f.options, signal()),
		).rejects.toThrow("Invalid deployment stage")
	})

	it.each([
		["QA", "qa"],
		["qa", "QA"],
		["Q".repeat(128), "q".repeat(128)],
	])(
		"records and recovers case-distinct managed stages in %s, %s order",
		async (firstStage, secondStage) => {
			const directory = await temporary()
			const f = await fixture()
			const prepare = (stage: string, operation: "deploy" | "destroy") =>
				prepareManaged(directory, { operation, stage }, f.options, signal())
			const firstDeployment = await prepare(firstStage, "deploy")
			await applyRevision(firstDeployment)
			await writeFile(join(firstDeployment.dataRoot, ".env"), `STAGE=${firstStage}\n`)
			f.next()
			const secondDeployment = await prepare(secondStage, "deploy")
			await applyRevision(secondDeployment)
			await writeFile(join(secondDeployment.dataRoot, ".env"), `STAGE=${secondStage}\n`)
			expect(firstDeployment.dataRoot.toLowerCase()).not.toBe(
				secondDeployment.dataRoot.toLowerCase(),
			)
			expect(firstDeployment.stage).toBe(firstStage)
			expect(secondDeployment.stage).toBe(secondStage)
			const downloads = [...f.calls]
			for (const deployment of [firstDeployment, secondDeployment]) {
				const recovered = await prepare(deployment.stage, "destroy")
				expect(recovered).toMatchObject({
					stage: deployment.stage,
					revision: deployment.revision,
					dataRoot: deployment.dataRoot,
				})
				expect(await readFile(join(recovered.dataRoot, ".env"), "utf8")).toBe(
					`STAGE=${deployment.stage}\n`,
				)
			}
			expect(firstDeployment.revision).toBe(first)
			expect(secondDeployment.revision).toBe(second)
			expect(f.calls).toEqual(downloads)
		},
	)

	it("keeps shared and partially deployed revisions visible to a source-cache inventory", async () => {
		const directory = await temporary()
		const f = await fixture()
		const third = "c".repeat(40)
		const base = join(directory, "deploy")
		const stages = join(base, "stages")
		const sources = join(base, "sources")
		const lock = await acquireOperation(base)
		const stageFile = (stage: string) => join(stages, stage, ".checkfu", "revision.json")
		const deploy = (stage: string, options = f.options) =>
			prepareManaged(directory, { operation: "deploy", stage }, options, signal())
		const candidates = async (preparing?: string): Promise<ReadonlyArray<string>> => {
			const isDirectory = (path: string) =>
				lstat(path).then(
					(info) => info.isDirectory(),
					() => false,
				)
			if (!(await isDirectory(stages)) || !(await isDirectory(sources))) {
				return []
			}
			const pins = new Set(preparing === undefined ? [] : [preparing])
			for (const entry of await readdir(stages, { withFileTypes: true })) {
				if (!entry.isDirectory()) {
					return []
				}
				try {
					const path = stageFile(entry.name)
					if (
						!(await lstat(join(stages, entry.name, ".checkfu"))).isDirectory() ||
						!(await lstat(path)).isFile()
					) {
						return []
					}
					const record = await readRevisions(join(stages, entry.name))
					if (record.applied === null && record.candidate === null) {
						return []
					}
					for (const source of [record.applied, record.candidate]) {
						if (source !== null) {
							pins.add(source.revision)
						}
					}
				} catch {
					return []
				}
			}
			return (await readdir(sources, { withFileTypes: true }))
				.filter(
					(entry) => entry.isDirectory() && REVISION.test(entry.name) && !pins.has(entry.name),
				)
				.map((entry) => entry.name)
				.sort()
		}
		try {
			const live = await deploy("live")
			await applyRevision(live)
			const staging = await deploy("staging")
			await applyRevision(staging)
			expect(live.root).toBe(staging.root)

			f.next()
			await expect(
				deploy("staging", {
					...f.options,
					install: async () => {
						throw new Error("installation failed before recording")
					},
				}),
			).rejects.toThrow("installation failed before recording")
			expect(await candidates(second)).toEqual([])
			expect(await candidates()).toEqual([second])
			expect(await readFile(stageFile("staging"), "utf8")).toContain(first)
			await applyRevision(await deploy("staging"))
			expect(await candidates()).toEqual([])

			f.next(third)
			const pending = await deploy("live")
			await beginApply(pending.dataRoot, source(third))
			expect(await candidates()).toEqual([])
			await expect(
				prepareManaged(directory, { operation: "destroy", stage: "live" }, f.options, signal()),
			).rejects.toThrow(`An apply from source ${third} may have changed this stage`)
			f.next(second)
			const retry = await deploy("live")
			expect(retry.revision).toBe(third)
			await applyRevision(retry)
			expect(await candidates()).toEqual([first])
			await symlink(join(sources, first), join(sources, "d".repeat(40)))
			expect(await candidates()).toEqual([first])

			const checkOfflineDestroy = async () => {
				const networkCalls = f.calls.slice()
				for (const [stage, revision] of [
					["live", third],
					["staging", second],
				] as const) {
					const destroy = await prepareManaged(
						directory,
						{ operation: "destroy", stage },
						f.options,
						signal(),
					)
					expect(destroy.revision).toBe(revision)
					expect(destroy.root).toBe(join(sources, revision))
				}
				expect(f.calls).toEqual(networkCalls)
			}
			await checkOfflineDestroy()
			const retired = join(directory, "retired")
			await rename(join(sources, first), retired)
			await checkOfflineDestroy()
			await rename(retired, join(sources, first))
			for (const root of [sources, stages]) {
				await rename(root, retired)
				expect(await candidates()).toEqual([])
				await symlink(retired, root)
				expect(await candidates()).toEqual([])
				await unlink(root)
				await rename(retired, root)
			}
			expect(await candidates()).toEqual([first])
			await mkdir(join(stages, "recovery", ".checkfu"), { recursive: true })
			expect(await candidates()).toEqual([])
			await writeFile(stageFile("recovery"), "{")
			expect(await candidates()).toEqual([])
			expect(await readFile(join(sources, first, "alchemy.run.ts"), "utf8")).toContain(
				"production stack",
			)
		} finally {
			await lock()
		}
	})

	it.each([
		{ stage: "qa", candidate: source(second) },
		{ stage: "QA", candidate: { ...source(first), image: image("c") } },
	])("prints a recovery command for $stage while live is active", async ({ stage, candidate }) => {
		const directory = await temporary()
		const f = await fixture()
		const deploy = (stage: string) =>
			prepareManaged(directory, { operation: "deploy", stage }, f.options, signal())
		const named = await deploy(stage)
		await applyRevision(named)
		const live = await deploy("live")
		await applyRevision(live)
		f.next(candidate.revision)
		await beginApply((await deploy(stage)).dataRoot, candidate)

		const files = [
			join(directory, "deploy", "active.json"),
			join(named.dataRoot, ".checkfu", "revision.json"),
			join(live.dataRoot, ".checkfu", "revision.json"),
		]
		const snapshot = () => Promise.all(files.map((file) => readFile(file, "utf8")))
		const before = await snapshot()
		expect(JSON.parse(before[0] ?? "")).toEqual({ stage: "live" })
		expect(await readRevisions(named.dataRoot)).toEqual({ applied: source(first), candidate })
		expect(await readRevisions(live.dataRoot)).toEqual({ applied: source(first), candidate: null })
		const reads = [...f.calls]

		const refused = await prepareManaged(
			directory,
			{ operation: "destroy", stage },
			f.options,
			signal(),
		).catch((error: unknown) => error)
		expect(await snapshot()).toEqual(before)
		expect(f.calls).toEqual(reads)
		if (!(refused instanceof Error)) {
			throw new Error("Expected the pending deployment to prevent destroy.")
		}
		expect(refused.message).toContain(
			`An apply from source ${candidate.revision} may have changed this stage.`,
		)
		expect(refused.message).not.toContain(named.dataRoot)
		expect(refused.message).not.toContain("~")
		const command = refused.message.match(/`checkfu deploy --stage ([a-z0-9_-]+)`/iu)
		expect(command?.[0]).toBe(`\`checkfu deploy --stage ${stage}\``)
		const retryStage = command?.[1]
		if (retryStage === undefined) {
			throw new Error("The refusal did not name a stage to retry.")
		}
		f.next("d".repeat(40))
		const retry = await prepareManaged(
			directory,
			{ operation: "deploy", stage: retryStage },
			{
				...f.options,
				distribution: {
					...f.distribution,
					release: async () => {
						throw new Error("Recovery must use the recorded source.")
					},
				},
			},
			signal(),
		)
		expect(retry).toMatchObject({ stage, dataRoot: named.dataRoot, ...candidate })
		await expect(beginApply(named.dataRoot, source("d".repeat(40)))).rejects.toThrow(
			"Run `checkfu deploy --stage <name>` with this deployment's stage name",
		)
		expect(await snapshot()).toEqual(before)
		expect(f.calls).toEqual(reads)
	})

	it("recovers a first partial deployment from its candidate source and image", async () => {
		const directory = await temporary()
		const f = await fixture()
		const deploying = await prepareManaged(directory, { operation: "deploy" }, f.options, signal())
		await beginApply(deploying.dataRoot, source(first))
		f.next()
		const retry = await prepareManaged(
			directory,
			{ operation: "deploy" },
			{
				...f.options,
				distribution: {
					...f.distribution,
					latest: async () => {
						throw new Error("Recovery must not depend on main or GitHub")
					},
				},
			},
			signal(),
		)
		expect(retry).toMatchObject(source(first))
		await expect(
			beginApply(retry.dataRoot, { ...source(first), image: image(second) }),
		).rejects.toThrow("Retry the pending apply with its recorded sandbox image")
		f.next()
		const recovered = await prepareManaged(
			directory,
			{ operation: "destroy", stage: deploying.stage },
			f.options,
			signal(),
		)
		expect(recovered).toMatchObject(source(first))
		expect(f.calls).toEqual(["latest", `source:${first}`, "runtime", "install"])
	})

	it("requires the current server protocol for both managed retry and destroy", async () => {
		const directory = await temporary()
		const current = await fixture()
		const previous = await fixture(2)
		const deploying = await prepareManaged(
			directory,
			{ operation: "deploy" },
			current.options,
			signal(),
		)
		await beginApply(deploying.dataRoot, source(first))
		await rm(deploying.root, { recursive: true })
		for (const operation of ["deploy", "destroy"] as const) {
			await expect(
				prepareManaged(
					directory,
					{ operation, stage: deploying.stage },
					previous.options,
					signal(),
				),
			).rejects.toThrow("Build and install the CLI package from a current Checkfu checkout")
		}
		expect(previous.calls).toEqual([`source:${first}`, `source:${first}`])
	})

	it("repairs missing dependencies without fetching recorded source or disturbing stage data", async () => {
		const directory = await temporary()
		const f = await fixture()
		const deploy = { operation: "deploy" as const, stage: "staging" }
		const ready = await prepareManaged(directory, deploy, f.options, signal())
		await applyRevision(ready)
		const marker = join(ready.root, ".checkfu", "installed")
		const modules = join(ready.root, "node_modules")
		const entry = join(modules, "alchemy", "bin", "cli.js")
		await rm(entry)
		await expect(
			prepareManaged(directory, deploy, { ...f.options, install: async () => {} }, signal()),
		).rejects.toThrow("Alchemy CLI")
		await expect(stat(marker)).rejects.toMatchObject({ code: "ENOENT" })
		await prepareManaged(directory, deploy, f.options, signal())
		await rm(modules, { recursive: true })
		f.next()
		const repaired = await prepareManaged(
			directory,
			{ operation: "destroy", stage: "staging" },
			f.options,
			signal(),
		)
		expect(repaired.revision).toBe(first)
		expect(repaired.dataRoot).toBe(ready.dataRoot)
		expect((await stat(entry)).isFile()).toBe(true)
		expect(await readFile(marker, "utf8")).toBe("1\n")
		expect(f.calls.filter((call) => call.startsWith("source:"))).toEqual([`source:${first}`])
		expect(f.calls.filter((call) => call === "install")).toHaveLength(3)
		expect(f.forced).toEqual([false, true, false])
	})

	it("recovers an interrupted install and never marks failed dependencies installed", async () => {
		const directory = await temporary()
		const f = await fixture()
		await expect(
			prepareManaged(
				directory,
				{ operation: "deploy" },
				{
					...f.options,
					install: async () => {
						throw new Error("interrupted install")
					},
				},
				signal(),
			),
		).rejects.toThrow("interrupted install")
		const ready = await prepareManaged(directory, { operation: "deploy" }, f.options, signal())
		await expect(readFile(join(ready.root, ".checkfu", "installed"), "utf8")).resolves.toBe("1\n")
		expect(f.calls.filter((call) => call.startsWith("source:"))).toHaveLength(1)
		expect(f.calls.filter((call) => call === "install")).toHaveLength(1)
	})

	it("explains legacy revision.json files with file path, stage, and recovery steps", async () => {
		const directory = await temporary()
		const f = await fixture()
		const dataRoot = join(directory, "deploy", "stages", "staging")
		const revisionFile = join(dataRoot, ".checkfu", "revision.json")
		await mkdir(join(dataRoot, ".checkfu"), { recursive: true })
		await writeFile(revisionFile, `${JSON.stringify({ revision: first }, null, "\t")}\n`)
		for (const operation of ["deploy", "destroy"] as const) {
			const error = await prepareManaged(
				directory,
				{ operation, stage: "staging" },
				f.options,
				signal(),
			).catch((error_: unknown) => error_)
			expect(error).toBeInstanceOf(Error)
			const message = (error as Error).message
			expect(message).toContain(revisionFile)
			expect(message).toContain('for stage "staging"')
			expect(message).toContain("older Checkfu CLI")
			expect(message).toContain("deploy --stage <name>")
			expect(message).toContain(dataRoot)
			expect(message).not.toContain("Missing key")
		}
		expect(f.calls).toEqual([])
	})

	it("names the file and stage when local deployment state files are corrupt", async () => {
		const directory = await temporary()
		const f = await fixture()
		const dataRoot = join(directory, "deploy", "stages", "staging")
		const metaDir = join(dataRoot, ".checkfu")
		await mkdir(metaDir, { recursive: true })

		const revisionFile = join(metaDir, "revision.json")
		for (const invalid of [
			"{",
			"{}",
			JSON.stringify({ applied: null, candidate: { revision: first } }),
		]) {
			await writeFile(revisionFile, invalid)
			const error = await prepareManaged(
				directory,
				{ operation: "deploy", stage: "staging" },
				f.options,
				signal(),
			).catch((error_: unknown) => error_)
			expect(error).toBeInstanceOf(Error)
			const message = (error as Error).message
			expect(message).toContain(revisionFile)
			expect(message).toContain('for stage "staging"')
			expect(message).toContain("is not a valid deployment revision journal")
			expect(message).not.toContain("older Checkfu CLI")
			expect(message).not.toContain("Missing key")
		}
		await rm(revisionFile)

		const verifiedFile = join(metaDir, "verified.json")
		await writeFile(verifiedFile, "{}")
		await expect(
			prepareManaged(directory, { operation: "deploy", stage: "staging" }, f.options, signal()),
		).rejects.toThrow(
			`${verifiedFile} for stage "staging" is not a valid verified deployment record. Remove ${verifiedFile} and re-run \`checkfu deploy --stage staging\` to re-verify readiness.`,
		)
		await rm(verifiedFile)

		const activeFile = join(directory, "deploy", "active.json")
		await writeFile(activeFile, "{}")
		await expect(
			prepareManaged(directory, { operation: "deploy" }, f.options, signal()),
		).rejects.toThrow(
			`${activeFile} is not a valid active deployment stage file. Pass \`--stage <name>\` explicitly, or remove ${activeFile}.`,
		)
		await rm(activeFile)

		await beginApply(dataRoot, source(first))
		await confirmApply(dataRoot, source(first))
		const releasesDir = join(metaDir, "releases")
		const releaseFile = join(releasesDir, `${first}.json`)
		await mkdir(releasesDir, { recursive: true })
		await writeFile(releaseFile, "{}")
		await expect(
			prepareManaged(directory, { operation: "deploy", stage: "staging" }, f.options, signal()),
		).rejects.toThrow(
			`${releaseFile} for stage "staging" is not a valid recorded release manifest.`,
		)
	})

	it("deploys a checkout into a managed stage, journaled as patched, and refuses one it cannot journal", async () => {
		const directory = await temporary()
		const checkout = await temporary()
		const f = await fixture()
		const git = (...args: ReadonlyArray<string>) =>
			execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim()
		await writeFile(
			join(checkout, "checkfu.deployment.json"),
			JSON.stringify({ protocol: 3, runtime: f.runtimeSpec }),
		)
		git("init", "--quiet")
		git("add", ".")
		git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "seed")
		const head = git("rev-parse", "HEAD")
		const request = { operation: "deploy", stage: "staging", fromCheckout: checkout } as const

		await expect(prepareManaged(directory, request, f.options, signal())).rejects.toThrow(
			`Run \`bun install\` in ${checkout} before deploying it.`,
		)
		await mkdir(join(checkout, "node_modules", "alchemy", "bin"), { recursive: true })
		await writeFile(join(checkout, "node_modules", "alchemy", "bin", "cli.js"), "")

		const installed = await prepareManaged(directory, request, f.options, signal())
		expect(installed).toMatchObject({
			root: checkout,
			revision: head,
			patched: true,
			image: undefined,
			release: undefined,
			rollbackTo: { unavailable: "a checkout is not a qualified release" },
		})
		expect(f.calls).toEqual(["runtime"])
		const patched = { ...source(head), patched: true } as const
		await beginApply(installed.dataRoot, patched)
		await confirmApply(installed.dataRoot, patched)
		await expect(readRevisions(installed.dataRoot, "staging")).resolves.toEqual({
			applied: patched,
			candidate: null,
		})

		const next = { ...source(first), patched: true } as const
		await chmod(join(installed.dataRoot, ".checkfu"), 0o500)
		try {
			await expect(beginApply(installed.dataRoot, next)).rejects.toThrow()
		} finally {
			await chmod(join(installed.dataRoot, ".checkfu"), 0o700)
		}
		await expect(readRevisions(installed.dataRoot, "staging")).resolves.toEqual({
			applied: patched,
			candidate: null,
		})

		await beginApply(installed.dataRoot, next)
		await expect(prepareManaged(directory, request, f.options, signal())).rejects.toThrow(
			`An apply from source ${first} may have changed this stage.`,
		)
	})

	it("refuses a checkout that does not hold the revision its stage runs, since that upgrade was never verified (KIR-681)", async () => {
		const directory = await temporary()
		const checkout = await temporary()
		const f = await fixture()
		const git = (...args: ReadonlyArray<string>) =>
			execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim()
		const commit = (message: string) =>
			git(
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.com",
				"commit",
				"--quiet",
				"--allow-empty",
				"-m",
				message,
			)
		await writeFile(
			join(checkout, "checkfu.deployment.json"),
			JSON.stringify({ protocol: 3, runtime: f.runtimeSpec }),
		)
		await mkdir(join(checkout, "node_modules", "alchemy", "bin"), { recursive: true })
		await writeFile(join(checkout, "node_modules", "alchemy", "bin", "cli.js"), "")
		await writeFile(join(checkout, ".gitignore"), "node_modules\n")
		git("init", "--quiet", "--initial-branch", "main")
		git("add", ".")
		commit("seed")
		const running = git("rev-parse", "HEAD")
		const request = { operation: "deploy", stage: "staging", fromCheckout: checkout } as const
		const installed = await prepareManaged(directory, request, f.options, signal())
		await beginApply(installed.dataRoot, { ...source(running), patched: true })
		await confirmApply(installed.dataRoot, { ...source(running), patched: true })

		// a checkout on a history of its own: what the stage runs is not in it
		git("checkout", "--quiet", "--orphan", "elsewhere")
		commit("elsewhere")
		const elsewhere = git("rev-parse", "HEAD")
		await expect(prepareManaged(directory, request, f.options, signal())).rejects.toThrow(
			`The checkout at ${elsewhere.slice(0, 12)} does not hold ${running.slice(0, 12)}, the revision stage staging runs, so its upgrade from it is not verified. Deploy a checkout that holds it, or a release that lists it.`,
		)

		// one that holds it goes on
		git("checkout", "--quiet", "main")
		commit("after")
		await expect(prepareManaged(directory, request, f.options, signal())).resolves.toMatchObject({
			revision: git("rev-parse", "HEAD"),
		})

		// a revision this checkout has never heard of is said so, with what to do
		await beginApply(installed.dataRoot, source(first))
		await confirmApply(installed.dataRoot, source(first))
		await expect(prepareManaged(directory, request, f.options, signal())).rejects.toThrow(
			`${first.slice(0, 12)}, the revision stage staging runs, is not in the checkout ${checkout}. Fetch it there, then deploy again.`,
		)
	})

	it("accepts stage journals that still carry the retired nativeImage field", async () => {
		const directory = await temporary()
		const dataRoot = join(directory, "deploy", "stages", "staging")
		const metaDir = join(dataRoot, ".checkfu")
		await mkdir(metaDir, { recursive: true })
		const legacySource = { ...source(first), nativeImage: image(second) }
		await writeFile(
			join(metaDir, "revision.json"),
			JSON.stringify({ applied: legacySource, candidate: null }),
		)
		await writeFile(join(metaDir, "verified.json"), JSON.stringify({ current: legacySource }))
		await expect(readRevisions(dataRoot, "staging")).resolves.toEqual({
			applied: source(first),
			candidate: null,
		})
		await expect(readVerified(dataRoot, "staging")).resolves.toEqual({
			current: source(first),
		})
	})

	it("bounds a silent package download in the dependency install unless the caller set a limit", async () => {
		const root = await temporary()
		const runtime = join(root, "runtime")
		await writeFile(runtime, '#!/bin/sh\nprintf %s "$BUN_CONFIG_HTTP_IDLE_TIMEOUT" > idle\n', {
			mode: 0o700,
		})
		await installDependencies(runtime, root, { PATH: "/usr/bin:/bin" }, signal())
		await expect(readFile(join(root, "idle"), "utf8")).resolves.toBe("30")
		await installDependencies(
			runtime,
			root,
			{ PATH: "/usr/bin:/bin", BUN_CONFIG_HTTP_IDLE_TIMEOUT: "5" },
			signal(),
		)
		await expect(readFile(join(root, "idle"), "utf8")).resolves.toBe("5")
	})

	it("excludes overlapping operations and releases ownership after completion", async () => {
		const directory = await temporary()
		const release = await acquireOperation(directory)
		await expect(acquireOperation(directory)).rejects.toThrow(
			"Another Checkfu deployment operation",
		)
		await release()
		await (
			await acquireOperation(directory)
		)()
		expect(
			managedEnvironment({
				BUN_OPTIONS: "--preload evil",
				NODE_OPTIONS: "--import evil",
				OPENAI_API_KEY: "keep",
				PATH: "/usr/bin",
			}),
		).toEqual({ OPENAI_API_KEY: "keep", PATH: "/usr/bin" })
	})
})

describe("deployment downloads", () => {
	const mainRef = "https://api.github.com/repos/checkfu/checkfu/git/ref/heads/main"

	it("looks up main through a warm cache and pins each archive to the resolved commit", async () => {
		const calls: Array<string> = []
		const cached = new Map<string, string>()
		let main = first
		const distribution = makeGithubDistribution(async (input) => {
			const url = typeof input === "object" && "url" in input ? input.url : String(input)
			calls.push(url)
			if (url.split("?")[0] === mainRef) {
				const revision = cached.get(url) ?? main
				cached.set(url, revision)
				return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: revision } })
			}
			return new Response("source")
		})
		const selected = await distribution.latest(signal())
		expect(selected).toBe(first)
		main = second
		await expect(distribution.source(selected, signal())).resolves.toEqual(
			new TextEncoder().encode("source"),
		)
		await expect(distribution.latest(signal())).resolves.toBe(second)
		expect(calls.map((url) => url.split("?")[0])).toEqual([
			mainRef,
			`https://codeload.github.com/checkfu/checkfu/tar.gz/${first}`,
			mainRef,
		])
		expect(calls[1]).toBe(`https://codeload.github.com/checkfu/checkfu/tar.gz/${first}`)
	})
	it("refuses unavailable, invalid and oversized main metadata before downloading source", async () => {
		for (const response of [
			new Response(null, { status: 403 }),
			new Response("not JSON"),
			Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: "../escape" } }),
			Response.json({ ref: "refs/heads/other", object: { type: "commit", sha: first } }),
			Response.json({ ref: "refs/heads/main", object: { type: "tag", sha: first } }),
			Response.json({
				ref: "refs/heads/main",
				object: { type: "commit", sha: first },
				padding: "x".repeat(16 * 1024),
			}),
		]) {
			const calls: Array<string> = []
			const distribution = makeGithubDistribution(async (input) => {
				calls.push(typeof input === "object" && "url" in input ? input.url : String(input))
				return response
			})
			await expect(distribution.latest(signal())).rejects.toThrow()
			expect(calls.map((url) => url.split("?")[0])).toEqual([mainRef])
		}
	})
	it("reports a failed source download", async () => {
		await expect(
			makeGithubDistribution(async () => new Response(null, { status: 403 })).source(
				first,
				signal(),
			),
		).rejects.toThrow("HTTP 403")
	})
	it.each([
		["missing release", "release", 404, "No qualified Checkfu release", "pending"],
		["unavailable release", "release", 503, "HTTP 503", "rejected"],
		["unavailable main ref", "latest", 503, "origin/main (GitHub HTTP 503)", "pending"],
		["unavailable asset", "asset", 503, "Deployment asset download failed (HTTP 503)", "rejected"],
	] as const)(
		"cancels the discarded HTTP body for %s",
		async (_, operation, status, message, cleanup) => {
			const pending = Promise.withResolvers<void>()
			let canceled = 0
			const response = new Response(
				new ReadableStream<Uint8Array>({
					cancel: () => {
						canceled += 1
						return cleanup === "pending"
							? pending.promise
							: Promise.reject(new Error("Cleanup failed"))
					},
				}),
				{ status },
			)
			const distribution = makeGithubDistribution(async () => response)
			try {
				const failure =
					operation === "release"
						? distribution.release(undefined, signal())
						: operation === "latest"
							? distribution.latest(signal())
							: distribution.source(first, signal())
				await expect(failure).rejects.toThrow(message)
				expect(canceled).toBe(1)
			} finally {
				pending.resolve()
			}
		},
	)

	it("releases an unconsumed response if cancellation wins while receiving its headers", async () => {
		const caller = new AbortController()
		const reason = new Error("Canceled during response")
		let canceled = 0
		const distribution = makeGithubDistribution(async () => {
			caller.abort(reason)
			return new Response(
				new ReadableStream<Uint8Array>({
					cancel: () => {
						canceled += 1
					},
				}),
				{ status: 404 },
			)
		})
		await expect(distribution.release(undefined, caller.signal)).rejects.toBe(reason)
		expect(canceled).toBe(1)
	})

	it("makes connection failures retryable for metadata and source downloads", async () => {
		const distribution = makeGithubDistribution(async () => {
			throw new TypeError("fetch failed")
		})
		await expect(distribution.latest(signal())).rejects.toMatchObject({
			exitCode: 7,
			message: expect.stringContaining("retry the original command with the same options"),
		})
		await expect(distribution.source(first, signal())).rejects.toMatchObject({
			exitCode: 7,
			message: expect.stringContaining("the deployment asset"),
		})
	})
	it.each([
		{ name: "the default release", selection: {}, path: "/releases/latest" },
		{
			name: "a tagged release",
			selection: { release: "v1.2.3", stage: "qa" },
			path: "/releases/tags/v1.2.3",
		},
		{
			name: "the edge branch",
			selection: { edge: true, stage: "qa" },
			path: "/git/ref/heads/main",
		},
	])(
		"preserves the original command for $name when lookup loses its connection",
		async ({ selection, path }) => {
			const f = await fixture()
			const secret = "fixture_release_read_token"
			for (const disconnect of ["before headers", "while reading the response"]) {
				const directory = await temporary()
				const base = join(directory, "deploy")
				const activeFile = join(base, "active.json")
				const live = join(base, "stages", "live")
				await mkdir(base)
				await writeFile(activeFile, JSON.stringify({ stage: "live" }))
				if ("stage" in selection) {
					await beginApply(live, source(first))
				}
				const snapshot = async () => ({
					entries: (await readdir(base, { recursive: true })).toSorted(),
					active: await readFile(activeFile, "utf8"),
					live: await readRevisions(live),
				})
				const before = await snapshot()
				const calls: Array<string> = []
				const distribution = makeGithubDistribution(async (input) => {
					calls.push(new URL(String(input)).pathname)
					const error = new TypeError(`fixture disconnect with ${secret}`)
					if (disconnect === "before headers") {
						throw error
					}
					return new Response(
						new ReadableStream({ start: (controller) => controller.error(error) }),
					)
				}, secret)
				const resolver = makeManagedResolver({ ...f.options, distribution })
				const run = () =>
					Effect.runPromise(
						resolver({ operation: "deploy", ...selection }).pipe(
							Effect.scoped,
							Effect.provide([
								NodeServices.layer,
								ConfigProvider.layer(ConfigProvider.fromUnknown({ CHECKFU_CONFIG_DIR: directory })),
							]),
						),
					)
				const host = path.startsWith("/releases/") ? "the Checkfu release" : "origin/main"
				const expected = {
					exitCode: 7,
					message: `Could not fetch ${host}. Check your connection and retry the original command with the same options.`,
				}
				await expect(run()).rejects.toMatchObject(expected)
				expect(await snapshot()).toEqual(before)
				await expect(run()).rejects.toMatchObject(expected)
				expect(await snapshot()).toEqual(before)
				expect(calls).toEqual(Array.from({ length: 2 }, () => `/repos/checkfu/checkfu${path}`))
			}
			expect(f.calls).toEqual([])
		},
	)
	it.each(["manifest", "released source", "edge source"] as const)(
		"reports a disconnect during the %s stream as a retryable deployment failure",
		async (asset) => {
			const f = await fixture(3, asset !== "edge source")
			const directory = await temporary()
			const secret = "sensitive-stream-failure"
			const published: DeploymentRelease = {
				version: 1,
				tag: "v1.0.0",
				revision: first,
				source_digest: sha256Digest(f.source),
				storage_lock_digest: sha256Digest(Buffer.from("shipped baseline")),
				workspace_image: `sha256:${"a".repeat(64)}`,
				native_image: `sha256:${"b".repeat(64)}`,
				cli: { version: "1", filename: "checkfu-1.tgz", integrity: `sha512-${"A".repeat(86)}==` },
				sdk: {
					version: "1",
					filename: "checkfu-sdk-1.tgz",
					integrity: `sha512-${"B".repeat(86)}==`,
				},
				upgrade_from: [],
				rollback_to: [],
			}
			const manifest = new TextEncoder().encode(JSON.stringify(published))
			const target =
				asset === "manifest"
					? "checkfu-release.json"
					: asset === "released source"
						? "checkfu-source.tar.gz"
						: first
			const paths: Array<string> = []
			let attempts = 0
			let broken = true
			const distribution = makeGithubDistribution(async (input) => {
				const path = new URL(String(input)).pathname
				paths.push(path)
				if (path.endsWith("/releases/latest")) {
					return Response.json({
						tag_name: published.tag,
						immutable: true,
						draft: false,
						prerelease: false,
						assets: [{ name: "checkfu-release.json", digest: sha256Digest(manifest) }],
					})
				}
				if (path.endsWith("/git/ref/heads/main")) {
					return Response.json({ ref: "refs/heads/main", object: { type: "commit", sha: first } })
				}
				if (path.endsWith(target)) {
					attempts += 1
					if (broken) {
						let sent = false
						return new Response(
							new ReadableStream<Uint8Array>(
								{
									pull(controller) {
										if (sent) {
											controller.error(new TypeError(secret))
										} else {
											sent = true
											controller.enqueue(Uint8Array.of(31, 139))
										}
									},
								},
								{ highWaterMark: 0 },
							),
						)
					}
				}
				if (path.endsWith("checkfu-release.json")) {
					return new Response(manifest)
				}
				const contents = path.endsWith("runtime.tgz")
					? await f.distribution.download(path, signal())
					: f.source
				return new Response(Uint8Array.from(contents))
			})
			const resolve = makeManagedResolver({ ...f.options, distribution })
			const run = () =>
				Effect.runPromise(
					resolve({
						operation: "deploy",
						...(asset === "edge source" ? { edge: true, stage: "development" } : {}),
					}).pipe(
						Effect.scoped,
						Effect.provide([
							NodeServices.layer,
							ConfigProvider.layer(ConfigProvider.fromUnknown({ CHECKFU_CONFIG_DIR: directory })),
						]),
					),
				)
			await expect(run()).rejects.toMatchObject({
				exitCode: 7,
				message:
					"Could not fetch the deployment asset. Check your connection and retry the command.",
			})
			expect(attempts).toBe(1)
			expect(paths.at(-1)?.endsWith(target)).toBe(true)
			expect(f.calls).toEqual([])
			expect(await readdir(join(directory, "deploy", "sources")).catch(() => [])).toEqual([])
			expect(
				await readFile(join(directory, "deploy", "active.json"), "utf8").catch(() => undefined),
			).toBeUndefined()
			broken = false
			const checkout = await run()
			expect("runtimeEnv" in checkout && checkout.runtimeEnv?.[DEPLOY_SOURCE_REVISION]).toBe(first)
			expect(attempts).toBe(2)
		},
	)

	it("preserves the caller's reason when a source body is canceled", async () => {
		const caller = new AbortController()
		const reason = new Error("Download canceled.")
		const distribution = makeGithubDistribution(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							caller.abort(reason)
							controller.error(new TypeError("Body closed"))
						},
					}),
				),
		)
		await expect(distribution.source(first, caller.signal)).rejects.toBe(reason)
	})

	it("preserves cancellation as the last asset bytes arrive", async () => {
		const caller = new AbortController()
		const reason = new Error("Download canceled.")
		const distribution = makeGithubDistribution(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								controller.enqueue(Uint8Array.of(31, 139))
								controller.close()
								caller.abort(reason)
							},
						},
						{ highWaterMark: 0 },
					),
				),
		)
		await expect(distribution.source(first, caller.signal)).rejects.toBe(reason)
	})

	it("preserves cancellation during release selection", async () => {
		const caller = new AbortController()
		const reason = new Error("Selection canceled.")
		const distribution = makeGithubDistribution(async () => {
			caller.abort(reason)
			throw new TypeError("aborted request")
		})
		await expect(distribution.release(undefined, caller.signal)).rejects.toBe(reason)
	})
	it("verifies runtime integrity before executing, detects cache corruption and can retry", async () => {
		const directory = await temporary()
		const f = await fixture()
		await expect(
			installRuntime(
				directory,
				f.runtimeSpec,
				"darwin-arm64",
				{
					...f.distribution,
					download: async () => new TextEncoder().encode("untrusted bytes"),
				},
				signal(),
			),
		).rejects.toThrow("integrity check")
		const binary = await installRuntime(
			directory,
			f.runtimeSpec,
			"darwin-arm64",
			f.distribution,
			signal(),
		)
		await expect(readFile(binary, "utf8")).resolves.toBe("verified runtime")
		expect((await stat(binary)).mode & 0o777).toBe(0o700)
		await chmod(binary, 0o600)
		await expect(
			installRuntime(directory, f.runtimeSpec, "darwin-arm64", f.distribution, signal()),
		).resolves.toBe(binary)
		expect((await stat(binary)).mode & 0o777).toBe(0o700)
		expect(f.calls).toEqual(["runtime"])
		await writeFile(binary, "tampered")
		await installRuntime(directory, f.runtimeSpec, "darwin-arm64", f.distribution, signal())
		await expect(readFile(binary, "utf8")).resolves.toBe("verified runtime")
		await expect(
			installRuntime(directory, f.runtimeSpec, "win32-x64", f.distribution, signal()),
		).rejects.toThrow("does not support")
	})

	it.each([symlink, link])(
		"rebuilds a linked cached executable without changing its target",
		async (makeLink) => {
			const directory = await temporary()
			const f = await fixture()
			const install = () =>
				installRuntime(directory, f.runtimeSpec, "darwin-arm64", f.distribution, signal())
			const binary = await install()
			const target = join(directory, "another-bun")
			await writeFile(target, await readFile(binary), { mode: 0o600 })
			await rm(binary)
			await makeLink(target, binary)

			await expect(install()).resolves.toBe(binary)
			expect(f.calls).toEqual(["runtime", "runtime"])
			expect((await stat(target)).mode & 0o777).toBe(0o600)
			expect((await stat(binary)).mode & 0o777).toBe(0o700)
			expect((await stat(binary)).ino).not.toBe((await stat(target)).ino)
		},
	)

	it.each([
		"../outside",
		"/absolute",
		"package/../../outside",
		String.raw`package/a\b`,
		"package/C:drive",
	])("rejects unsafe source entry %s", async (name) => {
		const directory = await temporary()
		const tar = await packTar([{ header: { name, type: "file", size: 4 }, body: "evil" }])
		await expect(extract(gzipSync(tar), directory)).rejects.toThrow()
	})

	it("rejects links and duplicate files instead of following them", async () => {
		const directory = await temporary()
		for (const tar of [
			await packTar([
				{ header: { name: "package/link", type: "symlink", linkname: "../outside", size: 0 } },
			]),
			await packTar([
				{ header: { name: "package/a", type: "file", size: 1 }, body: "1" },
				{ header: { name: "package/a", type: "file", size: 1 }, body: "2" },
			]),
		]) {
			await expect(extract(gzipSync(tar), directory)).rejects.toThrow()
		}
	})
})
