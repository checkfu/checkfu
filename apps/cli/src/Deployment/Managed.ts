import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
	lstat,
	mkdir,
	open,
	readFile,
	readdir,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises"
import { delimiter, dirname, join } from "node:path"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { CheckoutResolver, DEFAULT_STAGE } from "../Commands/Deploy.ts"
import type { AutomaticRollback, CheckoutRequest, ResolveCheckout } from "../Commands/Deploy.ts"
import { configError, isCliFailure } from "../Errors.ts"
import type { CliFailure } from "../Errors.ts"
import { configDirectory } from "../SavedConnection.ts"
import { extract, installRuntime } from "./Distribution.ts"
import type { Distribution } from "./Distribution.ts"
import {
	RELEASE_MANIFEST,
	RELEASE_SOURCE,
	decodeRelease,
	matchesReleaseImages,
	releaseAsset,
	sha256Digest,
} from "./Release.ts"
import type { DeploymentRelease } from "./Release.ts"
import {
	DEPLOY_PATCHED,
	DEPLOY_SOURCE_REVISION,
	MANAGED_DEPLOYMENT,
	checkDeploymentRevision,
	confirmReadiness,
	decodeLocalJson,
	destroySource,
	isVerified,
	readRevisions,
	readVerified,
	writeJson,
} from "./Revision.ts"
import { STAGE_PATTERN, stagePathComponent } from "./Stage.ts"

const decodeActive = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ stage: Schema.String })),
)
const decodeManifest = Schema.decodeUnknownSync(
	Schema.Struct({
		protocol: Schema.Literal(3),
		qualified_deployment: Schema.optionalKey(Schema.Boolean),
		runtime: Schema.Struct({
			version: Schema.String,
			targets: Schema.Record(
				Schema.String,
				Schema.Struct({ url: Schema.String, integrity: Schema.String }),
			),
		}),
	}),
)
const decodeIntegrity = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String))
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
const missing = (error: unknown) =>
	error instanceof Error && "code" in error && error.code === "ENOENT"

const readJson = async <A>(file: string, decode: (value: unknown) => A): Promise<A> =>
	decode(JSON.parse(await readFile(file, "utf8")))

const releaseFile = (root: string) => join(root, ".checkfu", RELEASE_MANIFEST)
const readRelease = (file: string, stage?: string) =>
	readFile(file, "utf8").then(
		(contents) =>
			decodeLocalJson(file, "recorded release manifest", contents, decodeRelease, { stage }),
		(error: unknown) => {
			if (!missing(error)) {
				throw error
			}
			return undefined
		},
	)

const incompatibleProtocol = (cause?: unknown) =>
	new Error(
		"This CLI and server use different deployment protocols. Build and install the CLI package from a current Checkfu checkout, then retry. See https://docs.checkfu.com/self-hosting/deploy.",
		{ cause },
	)

const readManifest = async (file: string, release?: DeploymentRelease) => {
	try {
		const manifest = await readJson(file, decodeManifest)
		if (release !== undefined && manifest.qualified_deployment !== true) {
			throw new Error("This release does not support qualified deployment.")
		}
		return manifest
	} catch (error) {
		throw Schema.isSchemaError(error) ? incompatibleProtocol(error) : error
	}
}

const replacedOperationLock = new Error("The operation lock was replaced.")

/** The lock spans resolution, installation, Alchemy, readiness, and saving the connection. */
export const acquireOperation = async (directory: string): Promise<() => Promise<void>> => {
	await mkdir(directory, { recursive: true, mode: 0o700 })
	const file = join(directory, "operation.lock")
	let handle
	try {
		handle = await open(file, "wx", 0o600)
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
			throw error
		}
		throw new Error(
			`Another Checkfu deployment operation holds ${file}. Wait for it to finish. If it was forcibly killed, confirm it is no longer running before removing that lock file.`,
			{ cause: error },
		)
	}
	let owned
	try {
		owned = await handle.stat()
		await handle.writeFile(JSON.stringify({ pid: process.pid }))
	} catch (error) {
		await rm(file, { force: true })
		throw error
	} finally {
		await handle.close()
	}
	return async () => {
		const current = await lstat(file)
		if (current.dev !== owned.dev || current.ino !== owned.ino) {
			throw replacedOperationLock
		}
		await rm(file)
	}
}

export const installDependencies = (
	runtime: string,
	root: string,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
	force = false,
): Promise<void> =>
	new Promise((resolve, reject) => {
		const child = spawn(
			runtime,
			[
				"--no-env-file",
				"install",
				"--frozen-lockfile",
				"--ignore-scripts",
				...(force ? ["--force"] : []),
			],
			{
				cwd: root,
				// Bun holds a silent download connection for 300 s before retrying, past this
				// install's own limit; 30 s lets its retry fetch the package again.
				env: { BUN_CONFIG_HTTP_IDLE_TIMEOUT: "30", ...env },
				stdio: ["ignore", "inherit", "inherit"],
				signal,
				timeout: 180_000,
			},
		)
		let failure: Error | undefined
		child.once("error", (error) => {
			failure = error
		})
		child.once("close", (code) =>
			failure !== undefined
				? reject(failure)
				: code === 0
					? resolve()
					: reject(
							new Error(
								`Deployment dependency installation did not finish (exit ${code}). Retry this command.`,
							),
						),
		)
	})

const fingerprint = async (root: string): Promise<Record<string, string>> => {
	const entries = await readdir(root, { recursive: true, withFileTypes: true })
	const files: Record<string, string> = {}
	for (const entry of entries) {
		if (entry.isSymbolicLink()) {
			throw new Error("Links are not supported in the deployment source.")
		}
		if (entry.isFile()) {
			const file = join(entry.parentPath, entry.name)
			files[file.slice(root.length + 1)] = hash(await readFile(file))
		}
	}
	return files
}

const sourceIsValid = async (root: string): Promise<boolean> => {
	try {
		const files = await readJson(join(root, ".checkfu", "integrity.json"), decodeIntegrity)
		if (!files["alchemy.run.ts"] || !files["bun.lock"] || !files["checkfu.deployment.json"]) {
			return false
		}
		for (const [name, expected] of Object.entries(files)) {
			if (
				name.split(/[\\/]/).some((segment) => !segment || segment === "." || segment === "..") ||
				!/^[a-f0-9]{64}$/.test(expected)
			) {
				return false
			}
			if (hash(await readFile(join(root, name))) !== expected) {
				return false
			}
		}
		return true
	} catch (error) {
		if (missing(error) || error instanceof SyntaxError || Schema.isSchemaError(error)) {
			return false
		}
		throw error
	}
}

const statIfPresent = (path: string) =>
	stat(path).catch((error: unknown) => {
		if (missing(error)) {
			return null
		}
		throw error
	})

export interface ManagedOptions {
	readonly distribution: Distribution
	readonly target: string
	readonly env: NodeJS.ProcessEnv
	readonly install: typeof installDependencies
	readonly announce: (message: string) => void
}

const resolveManagedStage = async (directory: string, request: CheckoutRequest) => {
	const base = join(directory, "deploy")
	let stage = request.stage
	if (request.operation === "destroy" && stage === undefined) {
		throw new Error(
			"Name the stage to delete: `checkfu destroy --stage <name>`. Destroy permanently deletes its data. To update, run `checkfu deploy` instead.",
		)
	}
	if (stage === undefined) {
		const activeFile = join(base, "active.json")
		try {
			const contents = await readFile(activeFile, "utf8")
			stage = decodeLocalJson(activeFile, "active deployment stage file", contents, decodeActive, {
				recovery: `Pass \`--stage <name>\` explicitly, or remove ${activeFile}.`,
			}).stage
		} catch (error) {
			if (!missing(error)) {
				throw error
			}
		}
	}
	stage ??= DEFAULT_STAGE
	if (!STAGE_PATTERN.test(stage)) {
		throw new Error("Invalid deployment stage. Nothing was changed.")
	}
	const dataRoot = join(base, "stages", stagePathComponent(stage))
	return { base, stage, dataRoot, recorded: await readRevisions(dataRoot, stage) }
}

const prepareSource = async (
	{ base, stage, dataRoot, recorded }: Awaited<ReturnType<typeof resolveManagedStage>>,
	request: CheckoutRequest,
	options: ManagedOptions,
	signal: AbortSignal,
) => {
	const { operation } = request
	const sourceRoot = (revision: string) => join(base, "sources", revision)
	const stageReleaseFile = (revision: string) =>
		join(dataRoot, ".checkfu", "releases", `${revision}.json`)
	const pending = recorded.destroy?.phase
	if (pending === "confirmed" || (operation === "deploy" && pending === "applying")) {
		throw new Error(`Finish the previous destroy with \`checkfu destroy --stage ${stage}\` first.`)
	}
	const destroying = operation === "destroy" ? destroySource(recorded, stage) : undefined
	const verified = operation === "deploy" ? await readVerified(dataRoot, stage) : undefined
	const applied = recorded.applied
	const appliedRelease =
		applied === null ? undefined : await readRelease(stageReleaseFile(applied.revision), stage)
	const from =
		applied !== null &&
		appliedRelease !== undefined &&
		matchesReleaseImages(appliedRelease, applied.image)
			? appliedRelease
			: undefined
	const awaitingReadiness =
		operation === "deploy" &&
		from !== undefined &&
		(!request.rollback || from.tag === request.release) &&
		recorded.candidate === null &&
		recorded.applied !== null &&
		!isVerified(verified?.current, recorded.applied)
			? recorded.applied
			: null
	const retained = destroying ?? recorded.candidate ?? awaitingReadiness
	if (request.rollback && retained === null && from === undefined) {
		throw new Error("Rollback requires a recorded qualified apply and no interrupted apply.")
	}
	if (request.edge && (from !== undefined || stage === "live" || stage === "production")) {
		throw new Error(
			`--edge deploys main to a development stage of its own, not to "${stage}". Pass \`--stage <name>\` with a stage that holds no release.`,
		)
	}
	const release =
		retained !== null
			? await readRelease(stageReleaseFile(retained.revision), stage)
			: request.edge || options.distribution.release === undefined
				? undefined
				: await options.distribution.release(request.release, signal)
	if (request.release !== undefined && release?.tag !== request.release) {
		throw new Error(
			"Finish verifying the recorded deployment before selecting a different release.",
		)
	}
	if (retained === null && release !== undefined && request.release === undefined) {
		const latest = `the latest release is ${release.tag}`
		options.announce(
			from !== undefined
				? `This stage is on ${from.tag}; ${latest}.`
				: applied === null
					? `This stage has no release yet; ${latest}.`
					: `This stage is on ${applied.revision.slice(0, 12)}, which is not a release; ${latest}.`,
		)
	}
	if (
		release !== undefined &&
		retained !== null &&
		!matchesReleaseImages(release, retained.image)
	) {
		throw new Error("The recorded apply uses an image different from its qualified release.")
	}
	if (release !== undefined && retained === null && recorded.applied !== null) {
		const previous = recorded.applied.revision
		if (request.rollback) {
			const target = verified?.current.revision === previous ? verified.previous : verified?.current
			if (
				from?.rollback_to.includes(release.revision) !== true ||
				target?.revision !== release.revision
			) {
				throw new Error("This release has no verified rollback to the requested revision.")
			}
		} else if (previous !== release.revision && !release.upgrade_from.includes(previous)) {
			throw new Error(
				`Release ${release.tag} has no verified upgrade from ${previous}. Select a qualified intermediate release.`,
			)
		}
	}
	const automaticRollback = async (): Promise<AutomaticRollback | undefined> => {
		if (operation !== "deploy" || request.rollback) {
			return undefined
		}
		if (release === undefined) {
			return { unavailable: "only a qualified release can be rolled back automatically" }
		}
		if (retained !== null) {
			return { unavailable: "this run re-checked an earlier apply instead of applying a release" }
		}
		const target = verified?.current
		if (target === undefined || target.revision === release.revision) {
			return { unavailable: "this stage has no earlier verified release" }
		}
		const previous = release.rollback_to.includes(target.revision)
			? await readRelease(stageReleaseFile(target.revision), stage)
			: undefined
		return previous === undefined
			? {
					unavailable: `release ${release.tag} has no verified rollback to ${target.revision.slice(0, 12)}`,
				}
			: { tag: previous.tag }
	}
	const rollbackTo = await automaticRollback()
	if (
		release !== undefined &&
		retained === null &&
		applied !== null &&
		applied.revision !== release.revision
	) {
		if (request.rollback) {
			options.announce("Rolling back server code only. Stored data stays at its current state.")
		} else if (rollbackTo !== undefined && "unavailable" in rollbackTo) {
			const current = from?.tag ?? applied.revision.slice(0, 12)
			options.announce(
				`No verified rollback from ${release.tag} to ${current}. This upgrade does not create a data restore point.`,
			)
		}
	}
	let revision: string
	if (retained === null && release !== undefined) {
		revision = release.revision
		options.announce(`Selected qualified release ${release.tag}…`)
	} else if (retained === null) {
		options.announce("Fetching the latest origin/main commit…")
		revision = await options.distribution.latest(signal)
	} else {
		revision = retained.revision
		if (awaitingReadiness !== null) {
			options.announce(`Checking readiness of applied source ${revision.slice(0, 12)}…`)
		} else if (destroying === undefined) {
			options.announce(`Finishing the interrupted deployment from ${revision.slice(0, 12)}…`)
		}
	}
	checkDeploymentRevision(recorded, revision, stage)
	const root = sourceRoot(revision)
	await mkdir(dirname(root), { recursive: true, mode: 0o700 })
	const cached = release === undefined ? undefined : await readRelease(releaseFile(root))
	if (
		!(await sourceIsValid(root)) ||
		(release !== undefined && cached?.source_digest !== release.source_digest)
	) {
		options.announce(`Preparing Checkfu ${revision.slice(0, 12)}…`)
		const temporary = `${root}.partial`
		await rm(temporary, { force: true, recursive: true })
		try {
			const archive =
				release === undefined
					? await options.distribution.source(revision, signal)
					: await options.distribution.download(releaseAsset(release.tag, RELEASE_SOURCE), signal)
			if (release !== undefined && sha256Digest(archive) !== release.source_digest) {
				throw new Error("The release source archive failed its integrity check.")
			}
			await extract(archive, temporary)
			const files = await fingerprint(temporary)
			const baseline =
				files["apps/api/test/persisted/Persisted.lock.json"] ?? files["checkfu.deployment.json"]
			if (release !== undefined && `sha256:${baseline}` !== release.storage_lock_digest) {
				throw new Error("The release storage lock failed its integrity check.")
			}
			await writeJson(join(temporary, ".checkfu", "integrity.json"), files)
			await writeJson(join(temporary, ".checkfu", "source.json"), {
				revision,
				baseline_sha256: baseline,
			})
			if (release !== undefined) {
				await writeJson(releaseFile(temporary), release)
			}
			// Validate the supported deployment protocol before executing downloaded code.
			await readManifest(join(temporary, "checkfu.deployment.json"), release)
			await rm(root, { force: true, recursive: true })
			await rename(temporary, root)
		} finally {
			await rm(temporary, { force: true, recursive: true })
		}
	}
	const manifest = await readManifest(join(root, "checkfu.deployment.json"), release)
	const runtime = await installRuntime(
		join(base, "runtimes"),
		manifest.runtime,
		options.target,
		options.distribution,
		signal,
	)
	const marker = join(root, ".checkfu", "installed")
	const modules = join(root, "node_modules")
	const entry = join(modules, "alchemy", "bin", "cli.js")
	const hasEntry = async () => (await statIfPresent(entry))?.isFile() === true
	const marked = await readFile(marker, "utf8").catch((error: unknown) => {
		if (missing(error)) {
			return ""
		}
		throw error
	})
	if (marked !== "1\n" || !(await hasEntry())) {
		await rm(marker, { force: true })
		options.announce("Installing deployment dependencies (no global tools required)…")
		await options.install(
			runtime,
			root,
			options.env,
			signal,
			(await statIfPresent(modules)) !== null,
		)
		if (!(await hasEntry())) {
			throw new Error("Installation did not produce the Alchemy CLI. Retry this command.")
		}
		await writeFile(marker, "1\n", { mode: 0o600 })
	}
	options.announce(
		`${operation === "destroy" ? "Using recorded" : "Deploying"} source ${revision} (stage ${stage}).`,
	)
	return {
		root,
		dataRoot,
		runtime,
		environment: {
			...options.env,
			PATH: [dirname(runtime), options.env.PATH].filter(Boolean).join(delimiter),
		},
		stage,
		revision,
		image: retained?.image,
		verifyOnly: awaitingReadiness !== null,
		rollbackTo,
		verify: () => confirmReadiness(dataRoot, revision, stage),
		release,
		select: async () => {
			if (release !== undefined && operation === "deploy") {
				await writeJson(stageReleaseFile(revision), release)
			}
			await writeJson(join(base, "active.json"), { stage })
		},
	}
}

const headOf = (checkout: string) =>
	new Promise<string>((resolve, reject) => {
		execFile("git", ["-C", checkout, "rev-parse", "HEAD"], (error, stdout) => {
			if (error === null) {
				resolve(stdout.trim())
			} else {
				reject(new Error(`${checkout} is not a git checkout: ${error.message}`))
			}
		})
	})

/** Whether `revision` is in the checkout's history at HEAD; undefined when the checkout has never heard of it. */
const holds = (checkout: string, revision: string) =>
	new Promise<boolean | undefined>((resolve, reject) => {
		execFile("git", ["-C", checkout, "cat-file", "-e", `${revision}^{commit}`], (missing) => {
			if (missing !== null) {
				resolve(undefined)
				return
			}
			execFile(
				"git",
				["-C", checkout, "merge-base", "--is-ancestor", revision, "HEAD"],
				(error) => {
					if (error === null) {
						resolve(true)
					} else if (error.code === 1) {
						resolve(false)
					} else {
						reject(
							new Error(`git could not compare ${revision} with ${checkout}: ${error.message}`),
						)
					}
				},
			)
		})
	})

/**
 * A checkout goes over what its stage runs only when it holds that revision: every other upgrade is
 * one nobody verified, as a release refuses one it does not list.
 */
const checkCheckoutUpgrade = async (
	checkout: string,
	revision: string,
	running: string | undefined,
	stage: string,
) => {
	if (running === undefined || running === revision) {
		return
	}
	const held = await holds(checkout, running)
	if (held === undefined) {
		throw new Error(
			`${running.slice(0, 12)}, the revision stage ${stage} runs, is not in the checkout ${checkout}. Fetch it there, then deploy again.`,
		)
	}
	if (!held) {
		throw new Error(
			`The checkout at ${revision.slice(0, 12)} does not hold ${running.slice(0, 12)}, the revision stage ${stage} runs, so its upgrade from it is not verified. Deploy a checkout that holds it, or a release that lists it.`,
		)
	}
}

/** A checkout deployed into a managed stage: journaled like a release, and marked as patched. */
const prepareCheckout = async (
	{ base, stage, dataRoot, recorded }: Awaited<ReturnType<typeof resolveManagedStage>>,
	checkout: string,
	options: ManagedOptions,
	signal: AbortSignal,
) => {
	const pending = recorded.destroy?.phase
	if (pending === "confirmed" || pending === "applying") {
		throw new Error(`Finish the previous destroy with \`checkfu destroy --stage ${stage}\` first.`)
	}
	const revision = checkDeploymentRevision(recorded, await headOf(checkout), stage)
	await checkCheckoutUpgrade(checkout, revision, recorded.applied?.revision, stage)
	const manifest = await readManifest(join(checkout, "checkfu.deployment.json"))
	if ((await statIfPresent(join(checkout, "node_modules", "alchemy", "bin", "cli.js"))) === null) {
		throw new Error(`Run \`bun install\` in ${checkout} before deploying it.`)
	}
	const runtime = await installRuntime(
		join(base, "runtimes"),
		manifest.runtime,
		options.target,
		options.distribution,
		signal,
	)
	options.announce(
		`Deploying the checkout ${checkout} at ${revision.slice(0, 12)} (stage ${stage}).`,
	)
	return {
		root: checkout,
		dataRoot,
		runtime,
		environment: {
			...options.env,
			PATH: [dirname(runtime), options.env.PATH].filter(Boolean).join(delimiter),
		},
		stage,
		revision,
		image: recorded.candidate?.image,
		verifyOnly: false,
		patched: true,
		rollbackTo: { unavailable: "a checkout is not a qualified release" } as AutomaticRollback,
		verify: () => confirmReadiness(dataRoot, revision, stage),
		release: undefined,
		select: () => writeJson(join(base, "active.json"), { stage }),
	}
}

const prepareStage = async (
	local: Awaited<ReturnType<typeof resolveManagedStage>>,
	request: CheckoutRequest,
	options: ManagedOptions,
	signal: AbortSignal,
) =>
	request.operation === "deploy" && request.fromCheckout !== undefined
		? prepareCheckout(local, request.fromCheckout, options, signal)
		: { ...(await prepareSource(local, request, options, signal)), patched: false }

export const prepareManaged = async (
	directory: string,
	request: CheckoutRequest,
	options: ManagedOptions,
	signal: AbortSignal,
) => prepareStage(await resolveManagedStage(directory, request), request, options, signal)

/** Keep caller-provided preload/configuration hooks out of the managed runtime. */
export const managedEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
	Object.fromEntries(
		Object.entries(env).filter(
			([name]) =>
				![
					"BUN_OPTIONS",
					"BUN_RUNTIME_TRANSPILER_CACHE_PATH",
					"BUN_INSTALL",
					"NODE_OPTIONS",
					"NODE_PATH",
					"BUN_BE_BUN",
				].includes(name),
		),
	)

const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) =>
	Effect.callback<A, CliFailure>((resume, signal) => {
		const pending = run(signal).then(
			(value) => resume(Effect.succeed(value)),
			(error: unknown) =>
				resume(
					Effect.fail(
						isCliFailure(error)
							? error
							: configError(error instanceof Error ? error.message : String(error)),
					),
				),
		)
		// Finish asynchronous cleanup before releasing the operation lock on cancellation.
		return Effect.promise(() => pending)
	})

export const makeManagedResolver =
	(options: ManagedOptions): ResolveCheckout =>
	(request) =>
		Effect.gen(function* () {
			const directory = yield* configDirectory
			if (Option.isNone(directory)) {
				return yield* configError(
					"Cannot locate a config directory. Set CHECKFU_CONFIG_DIR to an absolute path.",
				)
			}

			yield* Effect.acquireRelease(
				attempt(() => acquireOperation(join(directory.value, "deploy"))),
				(release) =>
					Effect.tryPromise({
						try: release,
						catch: (error) => {
							if (
								error === replacedOperationLock ||
								(error instanceof Error && "syscall" in error && "code" in error)
							) {
								return "LockReleaseFailed" as const
							}
							throw error
						},
					}).pipe(
						Effect.catch(() =>
							Effect.sync(() =>
								options.announce(
									"Warning: Could not release deploy/operation.lock. Check the operation result before retrying. Confirm no deployment operation owns the lock before removing it.",
								),
							),
						),
					),
			)
			const local = yield* attempt(() => resolveManagedStage(directory.value, request))
			if (request.operation === "destroy" && local.recorded.destroy?.phase === "confirmed") {
				return { dataRoot: local.dataRoot, finishedDestroy: local.recorded.destroy }
			}
			const installed = yield* attempt((signal) => prepareStage(local, request, options, signal))
			return {
				root: installed.root,
				dataRoot: installed.dataRoot,
				stage: installed.stage,
				runtime: installed.runtime,
				runtimeEnv: {
					[MANAGED_DEPLOYMENT]: "1",
					[DEPLOY_SOURCE_REVISION]: installed.revision,
					...(installed.patched ? { [DEPLOY_PATCHED]: "1" } : {}),
				},
				...(installed.image === undefined ? {} : { sandboxImage: installed.image }),
				environment: installed.environment,
				readyWithin: "3 minutes",
				managed: true,
				selectStage: () => attempt(() => installed.select()),
				verifyOnly: installed.verifyOnly,
				...(installed.rollbackTo === undefined ? {} : { rollbackTo: installed.rollbackTo }),
				...(installed.release === undefined
					? {}
					: { release: installed.release, confirmReady: () => attempt(() => installed.verify()) }),
			}
		})

export { CheckoutResolver }
