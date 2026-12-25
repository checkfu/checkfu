import { createHash } from "node:crypto"
import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, relative, sep } from "node:path"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import { configError } from "../Errors.ts"
import { configDirectory } from "../SavedConnection.ts"

export const MAX_HOST_MOUNTS = 8

/** A folder of the runner's machine that every session of its environment sees at `/mnt/host/<name>`. */
export interface HostMount {
	readonly name: string
	/** The folder's real path on the runner's machine. */
	readonly source: string
	readonly access: "read_only" | "read_write"
}

const MOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/u

const parse = (value: string) => {
	const parts = value.split(":")
	const writable = parts.length > 2 && parts.at(-1) === "rw"
	const named = writable ? parts.slice(0, -1) : parts
	return {
		path: named.slice(0, -1).join(":"),
		name: named.at(-1) ?? "",
		access: writable ? ("read_write" as const) : ("read_only" as const),
	}
}

const holds = (folder: string, path: string) => {
	const below = relative(folder, path)
	return below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below)
}

const realPath = (path: string) =>
	Effect.tryPromise({
		try: () => realpath(path),
		catch: () => configError(`--mount ${path} does not exist.`),
	})

/** Where the Docker this runner uses listens, when that is a socket on this machine. */
const dockerSocket = Effect.gen(function* () {
	const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
	const endpoint = yield* spawner
		.string(
			ChildProcess.make("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]),
		)
		.pipe(Effect.mapError((error) => configError(`Docker could not run: ${error.message}`)))
	const local = /^(?:unix|npipe):\/\/(.+)$/u.exec(endpoint.trim())?.[1]
	return (
		local ??
		(yield* configError(
			`--mount needs a Docker that runs on this machine; this one is at ${endpoint.trim() || "an unknown address"}.`,
		))
	)
})

/** The first Docker that mounts everything inside a read-only folder read-only too. */
const MIN_DOCKER = 25

const requireRecentDocker = Effect.gen(function* () {
	const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
	const versions = yield* spawner
		.string(
			ChildProcess.make("docker", [
				"version",
				"--format",
				"{{.Client.Version}} {{.Server.Version}}",
			]),
		)
		.pipe(Effect.mapError((error) => configError(`Docker could not run: ${error.message}`)))
	const old = versions
		.trim()
		.split(" ")
		.find((version) => Number.parseInt(version, 10) < MIN_DOCKER)
	if (old !== undefined) {
		return yield* configError(
			`--mount needs Docker ${MIN_DOCKER} or newer; this one is ${old}. Upgrade Docker, or start the runner without --mount.`,
		)
	}
})

/**
 * The folders the operator named, by real path. The operator's command line is the only list there
 * is. A folder that holds this user's home, Docker's socket or the CLI's saved connection is
 * refused: with those a session could act as the operator instead of in one folder. So are folders
 * inside one another: Docker looks a path up again for each container, and a session that can write
 * the outer folder could put a link where the inner one was.
 */
export const resolveHostMounts = (values: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		if (values.length === 0) {
			return []
		}
		const config = yield* configDirectory
		const savedConnection = Option.isNone(config)
			? undefined
			: yield* Effect.orElseSucceed(realPath(config.value), () => config.value)
		const kept = yield* Effect.forEach(
			[homedir(), "/var/run/docker.sock", yield* dockerSocket],
			(path) => Effect.orElseSucceed(realPath(path), () => path),
		)
		const mounts: Array<HostMount> = []
		for (const value of values) {
			const { path, name, access } = parse(value)
			if (!isAbsolute(path) || !MOUNT_NAME.test(name) || name === "rw" || name === "ro") {
				return yield* configError(
					`--mount ${value} must be <absolute path>:<name>, with :rw after it to let sessions write; a name is 1-64 lowercase letters, digits, - and _.`,
				)
			}
			if (mounts.some((mount) => mount.name === name)) {
				return yield* configError(`--mount names ${name} twice.`)
			}
			const source = yield* realPath(path)
			const found = yield* Effect.tryPromise({
				try: () => stat(source),
				catch: () => configError(`--mount ${path} could not be read.`),
			})
			if (!found.isDirectory()) {
				return yield* configError(`--mount ${path} is not a folder.`)
			}
			if (/[,"\n\r]/u.test(source)) {
				return yield* configError(`--mount ${path} has a comma, quote or line break in its path.`)
			}
			if (
				kept.some((protectedPath) => holds(source, protectedPath)) ||
				(savedConnection !== undefined &&
					(holds(source, savedConnection) || holds(savedConnection, source)))
			) {
				return yield* configError(
					`--mount ${path} holds your home folder, Docker's socket or Checkfu's saved connection. Name the folder sessions need instead.`,
				)
			}
			const nested = mounts.find(
				(mount) => holds(mount.source, source) || holds(source, mount.source),
			)
			if (nested !== undefined) {
				return yield* configError(
					`--mount ${path} and ${nested.source} are the same folder or one is inside the other. Name folders that are apart.`,
				)
			}
			mounts.push({ name, source, access })
		}
		yield* requireRecentDocker
		return mounts
	})

/** `docker run` arguments of the mounts. Whatever else is mounted inside a read-only folder is read-only too. */
export const hostMountArgs = (mounts: ReadonlyArray<HostMount>): ReadonlyArray<string> =>
	mounts.flatMap(({ name, source, access }) => [
		"--mount",
		[
			"type=bind",
			`source=${source}`,
			`target=/mnt/host/${name}`,
			"bind-propagation=rprivate",
			...(access === "read_only" ? ["readonly", "bind-recursive=readonly"] : []),
		].join(","),
	])

/** Names what a container was started with, so one with other folders or another writer is not used again. */
export const hostMountsDigest = (mounts: ReadonlyArray<HostMount>, writeAs?: number): string =>
	mounts.length === 0
		? ""
		: createHash("sha256")
				.update(
					JSON.stringify([
						writeAs ?? null,
						...mounts.map(({ name, source, access }) => [name, source, access]),
					]),
				)
				.digest("hex")

/**
 * Run as the container's root: gives the agent's user the id of the person who runs the runner, so
 * the files it writes in a mounted folder are theirs.
 */
export const WRITE_AS_SCRIPT = [
	'if [ "$(id -u workspace-agent 2>/dev/null)" = "$1" ]; then',
	'	echo "user id $1 is the workspace agent\'s in this image; run the runner as another user or mount without :rw" >&2',
	"	exit 1",
	"fi",
	'usermod --non-unique --uid "$1" agent || exit 1',
	"for directory in /workspace /mnt/session/outputs; do",
	'	[ ! -d "$directory" ] || chown agent "$directory" || exit 1',
	"done",
].join("\n")
