import { MAX_ARTIFACT_PATH_LENGTH } from "@checkfu/sdk/Limits"
import * as Base64 from "effect/encoding/Base64"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import { callSignal } from "./CallSignal.ts"
import { OutputEntry } from "./SessionOutputs.ts"
import type { OutputFiles } from "./SessionOutputs.ts"
import type { PassthroughDirent, PassthroughMount, PassthroughStat } from "@cloudflare/computer"
import type * as Effect from "effect/Effect"
import { AGENT_UNIX_USER } from "../Sandbox/Sandboxes.ts"
import type { Sandbox, SandboxError } from "../Sandbox/Sandboxes.ts"
import { WRITE_FILE } from "../Sandbox/WriteFile.ts"

type FsCode = "EAGAIN" | "EEXIST" | "EIO" | "EISDIR" | "ENOENT" | "ENOTDIR"

const failure = (code: FsCode, message: string): Error =>
	Object.assign(new Error(message), { code })

const MISSING = 44
const WRONG_KIND = 45
const EXISTS = 46
const READ_CHANGED = 47
const LINK = 48

const STAT = `[ -e "$1" ] || exit ${MISSING}; stat -L -c '%f %s %Y' -- "$1"`
const READDIR = `[ -d "$1" ] || { [ -e "$1" ] && exit ${WRONG_KIND}; exit ${MISSING}; }
find -L "$1" -mindepth 1 -maxdepth "$2" \\( -xtype l -type d -prune -printf '%y\\0%s\\0%Ts\\0%m\\0%P\\0' \\) -o -printf '%y\\0%s\\0%Ts\\0%m\\0%P\\0' | head -z -n "$3" | head -c "$4"`
// Open the resolved inode before reading so a pathname replacement cannot
// cause a chunk to mix the metadata of one file with the bytes of another.
const READ = `import base64, errno, os, stat, sys

def revision(file):
    return file.st_dev, file.st_ino, file.st_size, file.st_mtime_ns, file.st_ctime_ns

path, offset, limit = sys.argv[1:]
offset, limit = int(offset), int(limit)
missing = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP)
try:
    handle = os.open(path, os.O_PATH | os.O_CLOEXEC)
except OSError as error:
    if error.errno in missing:
        sys.exit(${MISSING})
    raise
try:
    if not stat.S_ISREG(os.fstat(handle).st_mode):
        sys.exit(${WRONG_KIND})
    fd = os.open("/proc/self/fd/" + str(handle), os.O_RDONLY | os.O_CLOEXEC)
    try:
        before = os.fstat(fd)
        expected = min(limit, max(0, before.st_size - offset))
        data = bytearray()
        while len(data) < expected:
            block = os.pread(fd, expected - len(data), offset + len(data))
            if not block:
                sys.exit(${READ_CHANGED})
            data.extend(block)
        first = revision(before)
        try:
            current = os.stat(path)
        except OSError as error:
            if error.errno in missing:
                sys.exit(${READ_CHANGED})
            raise
        if revision(os.fstat(fd)) != first or revision(current) != first:
            sys.exit(${READ_CHANGED})
        stamp = ":".join(map(str, first))
        print(f"{before.st_mode:x} {before.st_size} {before.st_mtime_ns // 1000000000} {stamp}", file=sys.stderr)
        sys.stdout.buffer.write(base64.b64encode(data))
    finally:
        os.close(fd)
finally:
    os.close(handle)
`
const STAGE_NEW = `mkdir -p -- "$1" || exit $?
staged=
trap '[ -z "$staged" ] || rmdir -- "$staged"' EXIT
while :; do
  staged=$(mktemp -d -- "$1/.checkfu-write-XXXXXXXXXX") || exit $?
  if [ "$staged" != "$2" ]; then
    printf '%s\\n' "$staged" || exit $?
    staged=
    exit 0
  fi
  rmdir -- "$staged" || exit $?
done`
const PLACE_NEW = `exec node -e '
try {
  require("node:fs").linkSync(process.argv[1], process.argv[2])
} catch (error) {
  if (error.code === "EEXIST") process.exit(${EXISTS})
  console.error(error.message)
  process.exitCode = 1
}
' -- "$1" "$2"`
const RM = `[ -e "$1" ] || [ -L "$1" ] || exit ${MISSING}
[ "$2" = recursive ] && exec rm -r -f -- "$1"
rm -f -- "$1" 2>/dev/null && exit 0
[ -d "$1" ] && [ ! -L "$1" ] && exit ${WRONG_KIND}
rm -f -- "$1"`
const KIND = `[ -L "$1" ] && exit ${LINK}; [ -d "$1" ] && exit ${WRONG_KIND}; [ -e "$1" ] || exit ${MISSING}`
const RENAME = `[ -e "$1" ] || [ -L "$1" ] || exit ${MISSING}; mv -T -- "$1" "$2"`

const FILE_KIND = 8
const DIRECTORY_KIND = 4

const statOf = (line: string): PassthroughStat | null => {
	const [rawMode = "", size = "", seconds = ""] = line.trim().split(" ")
	const mode = Number.parseInt(rawMode, 16)
	const kind = mode >> 12
	return kind !== FILE_KIND && kind !== DIRECTORY_KIND
		? null
		: {
				type: kind === FILE_KIND ? "file" : "dir",
				size: Number(size),
				mtime: Number(seconds) * 1000,
				mode: mode & 0o7777,
			}
}

const READ_CHUNK_BYTES = 1024 * 1024

const LISTING_ENTRIES = 100_000
const LISTING_BYTES = 16 * 1024 * 1024

const byteLength = (text: string): number => new TextEncoder().encode(text).byteLength

const bytesOf = async (
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal | undefined,
): Promise<Uint8Array> => {
	if (signal === undefined) {
		return new Uint8Array(await new Response(body).arrayBuffer())
	}
	const reader = body.getReader()
	let cancel: (() => void) | undefined
	try {
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				cancel = () => {
					controller.error(signal.reason)
					void reader.cancel(signal.reason).catch(() => undefined)
				}
				if (signal.aborted) {
					cancel()
				} else {
					signal.addEventListener("abort", cancel, { once: true })
				}
			},
			async pull(controller) {
				const chunk = await reader.read()
				if (signal.aborted) {
					return
				}
				if (chunk.done) {
					controller.close()
				} else {
					controller.enqueue(chunk.value)
				}
			},
		})
		return new Uint8Array(await new Response(input).arrayBuffer())
	} finally {
		if (cancel !== undefined) {
			signal.removeEventListener("abort", cancel)
		}
		reader.releaseLock()
	}
}

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => {
	const decoded = Base64.decode(text)
	if (Result.isFailure(decoded)) {
		throw failure("EIO", "The machine returned invalid base64 file contents.")
	}
	return new Uint8Array(decoded.success)
}

// Run as root: a mount's root may be missing under a directory only root can write to.
const MAKE_ROOT = `[ -e "$1" ] || [ -L "$1" ] || { mkdir -p -- "$1" 2>/dev/null && { [ "$(id -u)" -eq 0 ] && id -u ${AGENT_UNIX_USER} >/dev/null 2>&1 && chown ${AGENT_UNIX_USER}:${AGENT_UNIX_USER} -- "$1" && chmod 2775 -- "$1" || true; }; }`

export interface SandboxCallOptions {
	readonly internal?: true
	readonly retainOutcome?: true
	/** Only looks at the machine: it sleeps when it would have without this call. */
	readonly passive?: true
}

export type InSandbox = <A>(
	call: (sandbox: Sandbox) => Effect.Effect<A, SandboxError>,
	signal?: AbortSignal,
	access?: SandboxCallOptions,
) => Promise<A>

// The model names every path here, so each call runs as the user its commands run as.
const AS_AGENT = { user: AGENT_UNIX_USER } as const

const command =
	(script: string, args: ReadonlyArray<string>, stdin?: Uint8Array) => (sandbox: Sandbox) =>
		sandbox.exec(
			["sh", "-c", script, "sh", ...args],
			stdin === undefined ? AS_AGENT : { ...AS_AGENT, stdin },
		)

/**
 * What is at `path` in the machine, without following a symbolic link there: a mount's own `stat`
 * follows links, and the workspace answers `lstat` of a mounted path with it.
 */
export const lstatInSandbox = async (
	inSandbox: InSandbox,
	path: string,
): Promise<{ readonly isDirectory: boolean; readonly isSymbolicLink: boolean }> => {
	const signal = callSignal(undefined)
	signal?.throwIfAborted()
	const { exitCode, stderr } = await inSandbox(command(KIND, [path]), signal)
	switch (exitCode) {
		case 0:
			return { isDirectory: false, isSymbolicLink: false }
		case WRONG_KIND:
			return { isDirectory: true, isSymbolicLink: false }
		case LINK:
			return { isDirectory: false, isSymbolicLink: true }
		case MISSING:
			throw failure("ENOENT", `No such file or directory: ${path}`)
		default:
			throw failure("EIO", stderr.trim() || `exit code ${exitCode}`)
	}
}

export const makeSandboxMount = (root: string, inSandbox: InSandbox): PassthroughMount => {
	const at = (rel: string): string => (rel === "" ? root : `${root}/${rel}`)
	const dispatch = <A>(
		call: (sandbox: Sandbox) => Effect.Effect<A, SandboxError>,
		signal: AbortSignal | undefined,
		access?: SandboxCallOptions,
	): Promise<A> => {
		signal?.throwIfAborted()
		return inSandbox(
			(sandbox) => {
				signal?.throwIfAborted()
				return call(sandbox)
			},
			signal,
			access,
		)
	}

	const done = async (
		script: string,
		args: ReadonlyArray<string>,
		signal: AbortSignal | undefined,
		access?: SandboxCallOptions,
		stdin?: Uint8Array,
	): Promise<number> => {
		const { exitCode, stderr } = await dispatch(command(script, args, stdin), signal, access)
		if (exitCode !== 0 && exitCode !== MISSING && exitCode !== WRONG_KIND && exitCode !== EXISTS) {
			throw failure("EIO", stderr.trim() || `exit code ${exitCode}`)
		}
		return exitCode
	}
	// The mount's own root is made on first use, once it is found missing.
	const atRoot = async (
		rel: string,
		script: string,
		args: ReadonlyArray<string>,
		signal: AbortSignal | undefined,
	) => {
		const ran = await dispatch(command(script, args), signal)
		if (rel !== "" || ran.exitCode !== MISSING) {
			return ran
		}
		await dispatch((sandbox) => sandbox.exec(["sh", "-c", MAKE_ROOT, "sh", root]), signal)
		return dispatch(command(script, args), signal)
	}
	const absent = (rel: string): Error => failure("ENOENT", `No such file or directory: ${at(rel)}`)
	const readChanged = (rel: string): Error =>
		failure("EAGAIN", `File changed while reading: ${at(rel)}. Try again.`)

	const chunk = async (
		rel: string,
		offset: number,
		length: number,
		signal: AbortSignal | undefined,
		expectedRevision?: string,
	) => {
		const { exitCode, stdout, stderr } = await dispatch(
			(sandbox) =>
				sandbox.exec(
					["/usr/bin/python3", "-I", "-c", READ, at(rel), String(offset), String(length)],
					AS_AGENT,
				),
			signal,
		)
		if (
			exitCode === READ_CHANGED ||
			(expectedRevision !== undefined && (exitCode === MISSING || exitCode === WRONG_KIND))
		) {
			throw readChanged(rel)
		}
		if (exitCode === MISSING) {
			return null
		}
		if (exitCode === WRONG_KIND) {
			throw failure("EISDIR", `Is a directory: ${at(rel)}`)
		}
		const stat = statOf(stderr)
		const revision = stderr.trim().split(" ")[3]
		if (exitCode !== 0 || stat === null || revision === undefined || revision === "") {
			throw failure("EIO", stderr.trim() || `exit code ${exitCode}`)
		}
		if (expectedRevision !== undefined && revision !== expectedRevision) {
			throw readChanged(rel)
		}
		return { stat, revision, bytes: fromBase64(stdout) }
	}

	return {
		kind: "checkfu-sandbox",
		strategy: "passthrough",
		mode: "read-write",
		stat: async (rel, options) => {
			const { exitCode, stdout, stderr } = await atRoot(
				rel,
				STAT,
				[at(rel)],
				callSignal(options?.signal),
			)
			if (exitCode === MISSING) {
				return null
			}
			if (exitCode !== 0) {
				throw failure("EIO", stderr.trim() || `exit code ${exitCode}`)
			}
			return statOf(stdout)
		},
		readdir: async (rel, options) => {
			const limit = Math.min(options?.limit ?? LISTING_ENTRIES, LISTING_ENTRIES)
			const { exitCode, stdout, stderr } = await atRoot(
				rel,
				READDIR,
				[
					at(rel),
					options?.recursive === true ? "1000000" : "1",
					String((limit + 1) * 5),
					String(LISTING_BYTES),
				],
				callSignal(options?.signal),
			)
			if (exitCode === MISSING) {
				return null
			}
			if (exitCode === WRONG_KIND) {
				throw failure("ENOTDIR", `Not a directory: ${at(rel)}`)
			}
			if (exitCode !== 0) {
				throw failure("EIO", stderr.trim() || `exit code ${exitCode}`)
			}
			const fields = stdout.split("\0")
			if (fields.length > limit * 5 + 1 || byteLength(stdout) >= LISTING_BYTES) {
				throw failure(
					"EIO",
					`${at(rel)} holds more than ${limit} files and directories, or more names than one call lists. Ask for a narrower path, or list them with a command.`,
				)
			}
			const entries: Array<PassthroughDirent> = []
			for (let index = 0; index + 4 < fields.length; index += 5) {
				const kind = fields[index]
				const name = fields[index + 4] ?? ""
				if ((kind === "f" || kind === "d") && !name.includes("\\")) {
					entries.push({
						name,
						type: kind === "f" ? "file" : "dir",
						size: Number(fields[index + 1]),
						mtime: Math.round(Number(fields[index + 2]) * 1000),
						mode: Number.parseInt(fields[index + 3] ?? "", 8),
					})
				}
			}
			return entries
		},
		readFile: async (rel, options) => {
			const signal = callSignal(options?.signal)
			const offset = options?.range?.offset ?? 0
			const first = await chunk(
				rel,
				offset,
				Math.min(options?.range?.length ?? READ_CHUNK_BYTES, READ_CHUNK_BYTES),
				signal,
			)
			if (first === null) {
				return null
			}
			const length = Math.min(
				options?.range?.length ?? first.stat.size,
				Math.max(0, first.stat.size - offset),
			)
			if (first.bytes.byteLength !== Math.min(length, READ_CHUNK_BYTES)) {
				throw readChanged(rel)
			}
			const end = offset + length
			let next = offset
			return {
				stat: first.stat,
				offset,
				body: new ReadableStream<Uint8Array>({
					pull: async (controller) => {
						signal?.throwIfAborted()
						if (next >= end) {
							controller.close()
							return
						}
						const length = Math.min(READ_CHUNK_BYTES, end - next)
						const read =
							next === offset ? first : await chunk(rel, next, length, signal, first.revision)
						signal?.throwIfAborted()
						if (read === null || read.bytes.byteLength !== length) {
							throw readChanged(rel)
						}
						next += length
						controller.enqueue(read.bytes)
					},
				}),
			}
		},
		writeFile: async (rel, body, options) => {
			const signal = callSignal(options.signal)
			const content = await bytesOf(body, signal)
			const target = at(rel)
			const writeWithMode = async (path: string, access?: SandboxCallOptions) => {
				await done(WRITE_FILE, [path], signal, access, content)
				if (options.mode !== undefined) {
					await done('chmod "$2" -- "$1"', [path, options.mode.toString(8)], signal, access)
				}
			}
			if (options.exclusive === true) {
				const parent = target.slice(0, target.lastIndexOf("/")) || "/"
				// Wait for reservation to return its owned path even if cancellation races its dispatch.
				const stagedAccess = { retainOutcome: true } as const
				const staged = await dispatch(command(STAGE_NEW, [parent, target]), signal, stagedAccess)
				if (staged.exitCode !== 0 || staged.stdout.length === 0) {
					throw failure("EIO", staged.stderr.trim() || "Could not stage the new file.")
				}
				const directory = staged.stdout.trimEnd()
				const payload = `${directory}/file`
				try {
					await writeWithMode(payload, stagedAccess)
					if ((await done(PLACE_NEW, [payload, target], signal, stagedAccess)) === EXISTS) {
						throw failure("EEXIST", `File exists: ${target}`)
					}
				} finally {
					await done('rm -f -- "$1"; rmdir -- "$2"', [payload, directory], undefined, {
						internal: true,
					}).catch(() => undefined)
				}
			} else {
				await writeWithMode(target)
			}
		},
		mkdir: async (rel, options) => {
			await done(
				options.recursive === true ? 'mkdir -p -- "$1"' : 'mkdir -- "$1"',
				[at(rel)],
				callSignal(options.signal),
			)
		},
		rm: async (rel, options) => {
			const outcome = await done(
				RM,
				[at(rel), options.recursive === true ? "recursive" : ""],
				callSignal(options.signal),
			)
			if (outcome === MISSING) {
				throw absent(rel)
			}
			if (outcome === WRONG_KIND) {
				throw failure("EISDIR", `Is a directory: ${at(rel)}`)
			}
		},
		rename: async (from, to, options) => {
			if ((await done(RENAME, [at(from), at(to)], callSignal(options?.signal))) === MISSING) {
				throw absent(from)
			}
		},
		chmod: async (rel, mode, options) => {
			await done(
				`[ -e "$1" ] || exit ${MISSING}; chmod "$2" -- "$1"`,
				[at(rel), mode.toString(8)],
				callSignal(options?.signal),
			).then((outcome) => {
				if (outcome === MISSING) {
					throw absent(rel)
				}
			})
		},
	}
}

const OUTPUT_CHANGED = 47
const decodeOutputs = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(OutputEntry)))
const decodeOutputHash = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			size: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
			sha256: Schema.String,
		}),
	),
)

// The machine uses Linux. openat2 resolves the whole path underneath the held directory,
// even while another process changes names. Open only regular, singly linked files for reading.
const CAPTURE_OUTPUT = `
import base64, ctypes, errno, hashlib, json, os, stat, sys

class OpenHow(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in ("flags", "mode", "resolve")]

libc = ctypes.CDLL(None, use_errno=True)
sys_openat2 = 437  # Linux x86-64 and arm64
no_symlinks = 0x04
beneath = 0x08
no_xdev = 0x01
dir_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC

def under(parent, path, flags, resolve):
    how = OpenHow(flags, 0, resolve)
    fd = libc.syscall(sys_openat2, parent, os.fsencode(path), ctypes.byref(how), ctypes.sizeof(how))
    if fd < 0:
        number = ctypes.get_errno()
        raise OSError(number, os.strerror(number))
    return fd

def directory_state(metadata):
    return metadata.st_dev, metadata.st_ino, metadata.st_mtime_ns, metadata.st_ctime_ns

def list_outputs(root, limit, max_path):
    entries = []
    def walk(directory, prefix, expected):
        before = directory_state(os.fstat(directory))
        if expected is not None and before != directory_state(expected):
            sys.exit(${OUTPUT_CHANGED})
        with os.scandir(directory) as children:
            for child in children:
                path = prefix + child.name
                metadata = child.stat(follow_symlinks=False)
                if stat.S_ISDIR(metadata.st_mode):
                    kind = "dir" if len(path) <= max_path else "pruned_directory"
                elif stat.S_ISREG(metadata.st_mode) and metadata.st_nlink == 1:
                    kind = "file"
                else:
                    kind = "other"
                entries.append({"path": path, "type": kind, "size": metadata.st_size if kind == "file" else 0})
                if len(entries) >= limit:
                    return
                if kind == "dir":
                    nested = under(root, path, dir_flags, beneath | no_symlinks | no_xdev)
                    try:
                        walk(nested, path + "/", metadata)
                    finally:
                        os.close(nested)
                    if len(entries) >= limit:
                        return
        if directory_state(os.fstat(directory)) != before:
            sys.exit(${OUTPUT_CHANGED})
    walk(root, "", None)
    print(json.dumps(entries, ensure_ascii=True))

def check_output_state(before, after):
    if (before.st_size != after.st_size
        or before.st_mtime_ns != after.st_mtime_ns
        or before.st_ctime_ns != after.st_ctime_ns
        or after.st_nlink != 1):
        sys.exit(${OUTPUT_CHANGED})

def read_output(root, path, limit, inspect):
    handle = under(root, path, os.O_PATH | os.O_CLOEXEC, beneath | no_symlinks | no_xdev)
    try:
        before = os.fstat(handle)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            sys.exit(${WRONG_KIND})
        fd = os.open("/proc/self/fd/" + str(handle), os.O_RDONLY | os.O_CLOEXEC)
        try:
            if inspect and before.st_size > limit:
                check_output_state(before, os.fstat(fd))
                print("too_large", end="")
                return
            content = bytearray()
            while len(content) < limit:
                chunk = os.read(fd, limit - len(content))
                if not chunk:
                    break
                content.extend(chunk)
            after = os.fstat(fd)
            if len(content) != min(before.st_size, limit):
                sys.exit(${OUTPUT_CHANGED})
            check_output_state(before, after)
            sys.stdout.buffer.write(base64.b64encode(content))
        finally:
            os.close(fd)
    finally:
        os.close(handle)

def hash_output(root, path, limit):
    handle = under(root, path, os.O_PATH | os.O_CLOEXEC, beneath | no_symlinks | no_xdev)
    try:
        before = os.fstat(handle)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            sys.exit(${WRONG_KIND})
        fd = os.open("/proc/self/fd/" + str(handle), os.O_RDONLY | os.O_CLOEXEC)
        try:
            if before.st_size > limit:
                check_output_state(before, os.fstat(fd))
                print("too_large", end="")
                return
            digest = hashlib.sha256()
            total = 0
            while True:
                chunk = os.read(fd, 1048576)
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    sys.exit(${OUTPUT_CHANGED})
                digest.update(chunk)
            after = os.fstat(fd)
            if total != before.st_size:
                sys.exit(${OUTPUT_CHANGED})
            check_output_state(before, after)
            print(json.dumps({"size": before.st_size, "sha256": digest.hexdigest()}, ensure_ascii=True, separators=(",", ":")), end="")
        finally:
            os.close(fd)
    finally:
        os.close(handle)

def read_output_range(root, path, offset, length):
    handle = under(root, path, os.O_PATH | os.O_CLOEXEC, beneath | no_symlinks | no_xdev)
    try:
        before = os.fstat(handle)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            sys.exit(${WRONG_KIND})
        fd = os.open("/proc/self/fd/" + str(handle), os.O_RDONLY | os.O_CLOEXEC)
        try:
            expected = min(length, max(0, before.st_size - offset))
            content = bytearray()
            while len(content) < expected:
                chunk = os.pread(fd, expected - len(content), offset + len(content))
                if not chunk:
                    sys.exit(${OUTPUT_CHANGED})
                content.extend(chunk)
            after = os.fstat(fd)
            if len(content) != expected:
                sys.exit(${OUTPUT_CHANGED})
            check_output_state(before, after)
            sys.stdout.buffer.write(base64.b64encode(content))
        finally:
            os.close(fd)
    finally:
        os.close(handle)

if os.uname().machine not in ("x86_64", "aarch64"):
    raise RuntimeError("Output capture requires Linux x86-64 or arm64.")
mode, path, limit, arg = sys.argv[1:]
base = os.open("/", dir_flags)
try:
    root = under(base, path.lstrip("/"), dir_flags, beneath | no_symlinks)
except FileNotFoundError:
    sys.exit(${MISSING})
except OSError as error:
    if error.errno in (errno.ENOTDIR, errno.ELOOP):
        sys.exit(${WRONG_KIND})
    raise
finally:
    os.close(base)
try:
    if mode == "list":
        list_outputs(root, int(limit), int(arg))
    elif mode == "hash":
        hash_output(root, arg, int(limit))
    elif mode == "range":
        offset_s, length_s = limit.split(":", 1)
        read_output_range(root, arg, int(offset_s), int(length_s))
    else:
        read_output(root, arg, int(limit), mode == "inspect")
except OSError as error:
    if error.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.EXDEV, errno.EAGAIN):
        sys.exit(${OUTPUT_CHANGED})
    raise
finally:
    os.close(root)
`

export const makeSandboxOutputFiles = (root: string, inSandbox: InSandbox): OutputFiles => {
	const capture = async (
		mode: "list" | "read" | "inspect" | "hash" | "range",
		limit: string | number,
		argument: string,
	) => {
		const { exitCode, stdout, stderr } = await inSandbox((sandbox) =>
			sandbox.exec([
				"/usr/bin/python3",
				"-I",
				"-c",
				CAPTURE_OUTPUT,
				mode,
				root,
				String(limit),
				argument,
			]),
		)
		switch (exitCode) {
			case 0:
				return stdout
			case MISSING:
				throw failure("ENOENT", "Output directory is missing.")
			case WRONG_KIND:
				throw failure("ENOTDIR", "The output path must use regular files and directories.")
			case OUTPUT_CHANGED:
				throw failure("EAGAIN", "The output directory changed during capture.")
			default:
				throw failure("EIO", stderr.trim() || `Output capture failed with exit code ${exitCode}.`)
		}
	}
	return {
		list: async (limit) =>
			decodeOutputs(await capture("list", limit, String(MAX_ARTIFACT_PATH_LENGTH))),
		read: async (path, limit) => fromBase64(await capture("read", limit, path)),
		inspect: async (path, limit) => {
			const result = await capture("inspect", limit, path)
			return result === "too_large" ? result : fromBase64(result)
		},
		hash: async (path, limit) => {
			const result = await capture("hash", limit, path)
			return result === "too_large" ? result : decodeOutputHash(result)
		},
		readRange: async (path, offset, length) =>
			fromBase64(await capture("range", `${offset}:${length}`, path)),
	}
}
