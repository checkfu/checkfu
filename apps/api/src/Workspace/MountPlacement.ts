import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { MAX_MEMORY_CONTENT_BYTES } from "@checkfu/domain/Memory"
import { AGENT_UNIX_USER, SandboxError } from "../Sandbox/Sandboxes.ts"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"

/** Bytes of a stored file read and written at once; a larger file is staged in parts and joined. */
export const MOUNT_PART_BYTES = 4 * 1024 * 1024
const PART_STAGING = "/tmp/checkfu-mount-"
const JOIN_PARTS = `cat "$1"/* > "$2"`
/** Most paths one command names. */
const MOUNT_BATCH_FILES = 100
/** Splits stdin into files, given each one's path and size. `head -c` may read past its count. */
const WRITE_FILES = `while [ "$#" -gt 0 ]; do { [ "$2" = 0 ] || dd bs="$2" count=1 iflag=fullblock status=none; } > "$1" || exit 1; shift 2; done`
const MOUNT_PARENT = "/mnt"
/** Root's own folder beside the mounts: the lock, the list of what was placed, and staged files. */
const PLACEMENT_FOLDER = `${MOUNT_PARENT}/.checkfu`
/** Memory folders whose store left the session, or became read-only, before all in them was saved. */
const UNSAVED_FOLDER = "unsaved-memory"

/** A mounted file's bytes left in storage, read in bounded parts while it is written. */
export interface StoredContent {
	readonly _tag: "Stored"
	readonly size: number
	readonly read: (offset: number, length: number) => Effect.Effect<Uint8Array | null, SandboxError>
}

export type MountContent = string | Uint8Array | StoredContent

export interface FileToPlace {
	readonly relativePath: string
	readonly content: MountContent
	/** The same for the same bytes; null when it is not known, so the file is written again. */
	readonly identity: string | null
}

interface ReadOnlyRoot {
	readonly root: string
	/** Folders that are there also when they are empty. */
	readonly folders: ReadonlyArray<string>
	readonly files: ReadonlyArray<FileToPlace>
}

/** A memory file that was not saved, as the save saw it: by its hash, or by inode, size and ctime. */
export interface UnsavedFile {
	readonly path: string
	readonly sha256: string | null
	readonly stat: string | null
}

interface StoreToPlace {
	readonly name: string
	/** Which store the folder is of; null when it is not known, so the folder is written afresh. */
	readonly id: string | null
	readonly access: "read_write" | "read_only"
	readonly files: ReadonlyArray<FileToPlace & { readonly identity: string }>
	/** The text this machine last had in common with the store, undefined when that is not known. */
	readonly before: ReadonlyMap<string, string> | undefined
	/** Whether files placed since then may be newer than `before`; the machine's own list knows them. */
	readonly halfPlaced: boolean
	readonly unsaved: ReadonlyArray<UnsavedFile>
	/** Whether the folder is written afresh, whatever is in it. */
	readonly afresh: boolean
}

export interface Placement {
	readonly readOnly: ReadonlyArray<ReadOnlyRoot>
	readonly memoryRoot: string
	readonly stores: ReadonlyArray<StoreToPlace>
	/** What the last save left in the machine's memory folders, also of stores that are not placed again. */
	readonly saved: ReadonlyArray<{
		readonly name: string
		readonly hashes: ReadonlyMap<string, string>
	}>
	/** Whether roots with nothing in them are removed. */
	readonly removeEmptyRoots: boolean
}

/**
 * Makes the mount folders what is wanted and touches nothing that already is, so a process keeps the
 * files it has open. It first names the files it lacks and changes nothing; called again with those
 * staged, it moves each into place whole.
 *
 * Everything in the read-only roots is ours. A memory folder is the agent's: a file there goes only
 * when it holds what the store last had, or is one the last save refused. Any other changed since
 * that save, so it stays and keeps its old hash. The agent may also put links there, so every step
 * goes by directory descriptors and follows none.
 */
const PLACE_SCRIPT = `import fcntl, hashlib, json, os, pwd, stat, subprocess, sys, uuid

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
own, mount, agent, max_bytes = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
want = json.load(sys.stdin)
staged = set(want["staged"])
staging = os.path.join(own, want["staging"])
root_user = os.geteuid() == 0
try:
    entry = pwd.getpwnam(agent)
    agent_ids = (entry.pw_uid, entry.pw_gid)
except KeyError:
    agent_ids = (0, 0)

os.makedirs(own, 0o700, exist_ok=True)
lock = open(os.path.join(own, "lock"), "w")
fcntl.flock(lock, fcntl.LOCK_EX)
list_path = os.path.join(own, "placed.json")
trash = os.path.join(own, "trash-" + uuid.uuid4().hex)

def read_list():
    try:
        with open(list_path, encoding="utf-8") as file:
            found = json.load(file)
        if all(isinstance(value, list) for value in found["files"].values()) and all(
            isinstance(store["hashes"], dict) and "id" in store and "access" in store
            for store in found["stores"].values()
        ):
            return found
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return None

placed = read_list()

def give(fd, mode, ids):
    # Only root gives files away; run by anyone else, as in a test, the files stay theirs.
    if root_user:
        os.fchown(fd, *ids)
        os.fchmod(fd, mode)

def look(fd, name):
    try:
        return os.lstat(name, dir_fd=fd)
    except FileNotFoundError:
        return None

def drop(fd, name):
    os.makedirs(trash, 0o700, exist_ok=True)
    os.rename(name, os.path.join(trash, uuid.uuid4().hex), src_dir_fd=fd)

def folder(fd, name, mode, ids):
    found = look(fd, name)
    if found is not None and not stat.S_ISDIR(found.st_mode):
        drop(fd, name)
        found = None
    if found is None:
        os.mkdir(name, 0o755, dir_fd=fd)
    opened = os.open(name, DIR, dir_fd=fd)
    if found is None:
        give(opened, mode, ids)
    return opened

def walk(fd, parts):
    opened = os.dup(fd)
    for part in parts:
        try:
            following = os.open(part, DIR, dir_fd=opened)
        finally:
            os.close(opened)
        opened = following
    return opened

def parents(path):
    parts = path.split("/")
    return ["/".join(parts[:end]) for end in range(1, len(parts))]

def under(fd):
    found = {}
    pending = [""]
    while pending:
        prefix = pending.pop()
        try:
            opened = walk(fd, prefix.split("/") if prefix else [])
        except OSError:
            continue
        try:
            for name in os.listdir(opened):
                entry = look(opened, name)
                if entry is None:
                    continue
                path = prefix + "/" + name if prefix else name
                found[path] = entry
                if stat.S_ISDIR(entry.st_mode):
                    pending.append(path)
        finally:
            os.close(opened)
    return found

def at(fd, path, work):
    head, _, name = path.rpartition("/")
    opened = walk(fd, head.split("/") if head else [])
    try:
        return work(opened, name)
    finally:
        os.close(opened)

def digest(fd, path):
    def read(opened, name):
        file = os.open(name, FILE, dir_fd=opened)
        try:
            found = os.fstat(file)
            if not stat.S_ISREG(found.st_mode) or found.st_size > max_bytes:
                return None
            sha = hashlib.sha256()
            while True:
                chunk = os.read(file, 65536)
                if not chunk:
                    return sha.hexdigest()
                sha.update(chunk)
        finally:
            os.close(file)
    try:
        return at(fd, path, read)
    except OSError:
        return None

def put(fd, path, index, mode, ids):
    source = os.path.join(staging, str(index))
    file = os.open(source, FILE)
    try:
        give(file, mode, ids)
    finally:
        os.close(file)
    at(fd, path, lambda opened, name: os.rename(source, name, dst_dir_fd=opened))

def open_root(path, make):
    opened = os.open(mount, DIR)
    for part in path.split("/"):
        try:
            if not make:
                found = look(opened, part)
                if found is None or not stat.S_ISDIR(found.st_mode):
                    return None
            following = folder(opened, part, 0o755, (0, 0))
        finally:
            os.close(opened)
        opened = following
    return opened

def drop_root(path):
    fd = os.open(mount, DIR)
    try:
        at(fd, path, lambda opened, name: look(opened, name) and drop(opened, name))
    except FileNotFoundError:
        pass
    finally:
        os.close(fd)

def disk_of(path):
    fd = open_root(path, False)
    if fd is None:
        return {}
    try:
        return under(fd)
    finally:
        os.close(fd)

def stat_of(found):
    return f"{found.st_ino}:{found.st_size}:{found.st_ctime_ns}"

need = []

def plan_root(root):
    disk = disk_of(root["root"])
    known = placed["files"] if placed else {}
    missing = []
    for index, path, identity in root["files"]:
        found = disk.get(path)
        same = (
            identity is not None
            and found is not None
            and stat.S_ISREG(found.st_mode)
            and known.get(root["root"] + "/" + path) == [identity, found.st_size, found.st_mtime_ns]
        )
        if not same:
            missing.append((index, path))
            if index not in staged:
                need.append(index)
    return disk, missing

def apply_root(root, planned, files):
    disk, missing = planned
    wanted = {path for _, path, _ in root["files"]}
    folders = {parent for path in wanted for parent in parents(path)}
    for path in root["folders"]:
        folders.update([*parents(path), path])
    fd = open_root(root["root"], True)
    try:
        give(fd, 0o555, (0, 0))
        gone = set()
        for path in sorted(disk):
            if any(parent in gone for parent in parents(path)):
                continue
            is_folder = stat.S_ISDIR(disk[path].st_mode)
            kept = path in folders if is_folder else path in wanted and stat.S_ISREG(disk[path].st_mode)
            if not kept:
                at(fd, path, drop)
                gone.add(path)
        for path in sorted(folders):
            os.close(at(fd, path, lambda opened, name: folder(opened, name, 0o555, (0, 0))))
        for index, path in missing:
            put(fd, path, index, 0o444, (0, 0))
        for _, path, identity in root["files"]:
            found = at(fd, path, look)
            files[root["root"] + "/" + path] = [identity, found.st_size, found.st_mtime_ns]
    finally:
        os.close(fd)

def set_aside(name, store):
    known = placed["stores"].get(name) if placed else None
    if known is None or known["id"] is None or known["access"] == "read_only":
        return
    if store and (store["id"], store["access"]) == (known["id"], known["access"]):
        return
    path = want["memory_root"] + "/" + name
    fd = open_root(path, False)
    if fd is None:
        return
    try:
        # A placement that stopped half way may have put the new store's files here already.
        placing = {file: sha for _, file, sha in store["files"]} if store else {}
        known_texts = (known["hashes"], want["saved"].get(name, {}), placing)
        unsaved = any(
            stat.S_ISREG(found.st_mode)
            and digest(fd, file) not in [texts.get(file, "") for texts in known_texts]
            for file, found in under(fd).items()
        )
    finally:
        os.close(fd)
    if not unsaved:
        return
    target = open_root("${UNSAVED_FOLDER}", True)
    source = open_root(want["memory_root"], False)
    try:
        give(target, 0o755, (0, 0))
        free, count = name, 1
        while look(target, free) is not None:
            count += 1
            free = f"{name}-{count}"
        os.rename(name, free, src_dir_fd=source, dst_dir_fd=target)
    finally:
        os.close(source)
        os.close(target)
    answer["aside"].append([name, "${MOUNT_PARENT}/${UNSAVED_FOLDER}/" + free])

def plan_store(store):
    name = store["name"]
    known = placed["stores"].get(name) if placed else None
    afresh = (
        store["afresh"]
        or known is None
        or store["id"] is None
        or known["id"] != store["id"]
        or known["access"] != store["access"]
    )
    wanted = {path: (index, sha) for index, path, sha in store["files"]}
    folders = {parent for path in wanted for parent in parents(path)}
    before = store["before"]
    listed = known["hashes"] if known and (before is None or store["half_placed"]) else {}
    before = {**listed, **(before or {})}
    unsaved = {}
    for path, sha, seen in store["unsaved"]:
        unsaved[path] = (sha, seen)
    fixed = store["access"] == "read_only"
    path_of = want["memory_root"] + "/" + name
    fd = None if afresh else open_root(path_of, False)
    # A dict keeps its order. A blocked memory has something of the agent's in its place.
    go, left, blocked, outdated, missing, equal = {}, set(), set(), [], [], set()
    if fd is not None:
        try:
            disk = under(fd)
            for path in sorted(disk):
                found = disk[path]
                sha, seen = unsaved.get(path, (None, None))
                if any(parent in go for parent in parents(path)):
                    continue
                if stat.S_ISDIR(found.st_mode):
                    if seen == stat_of(found) or (fixed and path not in folders):
                        go[path] = True
                    continue
                if not stat.S_ISREG(found.st_mode):
                    if fixed or path in wanted or path in folders:
                        go[path] = True
                    continue
                held = digest(fd, path)
                if path in wanted and held == wanted[path][1]:
                    equal.add(path)
                elif held is not None and held in (before.get(path), listed.get(path)) and not fixed:
                    go[path] = True
                    outdated.append(path)
                elif fixed or (held is not None and held == sha) or seen == stat_of(found):
                    go[path] = True
                else:
                    left.add(path)
            for path in wanted:
                found = disk.get(path)
                if found is not None and stat.S_ISDIR(found.st_mode) and path not in go:
                    if any(other.startswith(path + "/") for other in left):
                        blocked.add(path)
                    else:
                        go[path] = True
        finally:
            os.close(fd)
    for path, (index, _) in wanted.items():
        if any(parent in left for parent in parents(path)):
            blocked.add(path)
        if path in equal or path in left or path in blocked:
            continue
        missing.append((index, path))
        if index not in staged:
            need.append(index)
    return {
        "path": path_of,
        "afresh": afresh,
        "go": go,
        "left": left,
        "blocked": blocked,
        "outdated": outdated,
        "missing": missing,
        "wanted": wanted,
        "folders": folders,
        "before": before,
    }

def apply_store(store, plan, answer, stores):
    ids = (0, 0) if store["access"] == "read_only" else agent_ids
    dir_mode, mode = (0o555, 0o444) if store["access"] == "read_only" else (0o775, 0o664)
    name, wanted, before = store["name"], plan["wanted"], plan["before"]
    if plan["afresh"]:
        drop_root(plan["path"])
    fd = open_root(plan["path"], True)
    try:
        give(fd, dir_mode, ids)
        emptied = set()
        for path in plan["go"]:
            try:
                at(fd, path, drop)
            except OSError:
                continue
            emptied.update(parents(path))
        for path in sorted(emptied - plan["folders"], reverse=True):
            try:
                at(fd, path, lambda opened, last: os.rmdir(last, dir_fd=opened))
            except OSError:
                pass
        unplaced = set(plan["blocked"])
        for index, path in plan["missing"]:
            try:
                for parent in parents(path):
                    os.close(at(fd, parent, lambda opened, last: folder(opened, last, dir_mode, ids)))
                put(fd, path, index, mode, ids)
            except OSError:
                unplaced.add(path)
    finally:
        os.close(fd)
    kept = {path: before.get(path) for path in plan["left"]}
    kept.update({path: None for path in unplaced})
    for path, sha in kept.items():
        answer["kept"].append([name, path, sha])
    answer["outdated"].extend([name, path] for path in plan["outdated"])
    hashes = {path: sha for path, (_, sha) in wanted.items() if path not in kept}
    hashes.update({path: sha for path, sha in kept.items() if sha is not None})
    stores[name] = {"id": store["id"], "access": store["access"], "hashes": hashes}

roots = [(root, plan_root(root)) for root in want["roots"]]
stores = [(store, plan_store(store)) for store in want["stores"]]
if need:
    print(json.dumps({"need": need}))
    sys.exit(0)

files, names, answer = {}, {}, {"kept": [], "outdated": [], "aside": []}
to_place = {store["name"]: store for store in want["stores"]}
for name in placed["stores"] if placed else []:
    set_aside(name, to_place.get(name))
for path in want["remove"]:
    drop_root(path)
for root, planned in roots:
    apply_root(root, planned, files)
if stores:
    fd = open_root(want["memory_root"], True)
    try:
        give(fd, 0o755, (0, 0))
        held = {store["name"] for store, _ in stores}
        for name in os.listdir(fd):
            if name not in held:
                drop(fd, name)
    finally:
        os.close(fd)
for store, planned in stores:
    apply_store(store, planned, answer, names)

written = os.path.join(own, "placed-" + uuid.uuid4().hex)
with open(written, "w", encoding="ascii") as file:
    json.dump({"files": files, "stores": names}, file)
os.replace(written, list_path)
for name in os.listdir(own):
    if name not in ("lock", "placed.json"):
        subprocess.run(["rm", "-rf", "--", os.path.join(own, name)], check=False)
print(json.dumps(answer))
`

const PlaceAnswer = Schema.fromJsonString(
	Schema.Union([
		Schema.Struct({ need: Schema.Array(Schema.Int) }),
		Schema.Struct({
			/** Memory left as the agent has it or not placed, with the hash its next save goes by. */
			kept: Schema.Array(
				Schema.Tuple([Schema.String, Schema.String, Schema.NullOr(Schema.String)]),
			),
			/** Memory whose saved text gave way to the store's newer one, or that the store removed. */
			outdated: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
			/** Memory folders with unsaved text that the store there now cannot take, moved to a folder. */
			aside: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
		}),
	]),
)
const decodePlaceAnswer = Schema.decodeUnknownEffect(PlaceAnswer)

export const toBytes = (content: string | Uint8Array): Uint8Array =>
	typeof content === "string" ? new TextEncoder().encode(content) : content

const readPart = (path: string, content: StoredContent, offset: number, length: number) =>
	content.read(offset, length).pipe(
		Effect.filterOrFail(
			(bytes): bytes is Uint8Array => bytes !== null && bytes.byteLength === length,
			() => new SandboxError({ message: `Mounted file ${path} is no longer available.` }),
		),
	)

interface FileToWrite {
	/** Where it is mounted, for a message. */
	readonly name: string
	readonly path: string
	readonly content: MountContent
}

const writeStored = (
	sandbox: Sandbox,
	{ name, path }: FileToWrite,
	content: StoredContent,
): Effect.Effect<void, SandboxError> => {
	const staging = `${PART_STAGING}${crypto.randomUUID()}`
	return Effect.gen(function* () {
		yield* sandbox.exec(["mkdir", "-p", "--", staging])
		const parts = Math.ceil(content.size / MOUNT_PART_BYTES)
		for (let part = 0; part < parts; part += 1) {
			const offset = part * MOUNT_PART_BYTES
			const bytes = yield* readPart(
				name,
				content,
				offset,
				Math.min(MOUNT_PART_BYTES, content.size - offset),
			)
			yield* sandbox.writeFile(`${staging}/${String(part).padStart(8, "0")}`, bytes)
		}
		const joined = yield* sandbox.exec(["sh", "-c", JOIN_PARTS, "sh", staging, path])
		if (joined.exitCode !== 0) {
			return yield* new SandboxError({
				message: `Could not write mounted file ${name}: ${joined.stderr.trim()}`,
			})
		}
	}).pipe(Effect.ensuring(Effect.ignore(sandbox.exec(["rm", "-rf", "--", staging]))))
}

/** Writes files, many to a command: each command is a round trip to the machine. */
const writeFiles = (
	sandbox: Sandbox,
	files: ReadonlyArray<FileToWrite>,
): Effect.Effect<void, SandboxError> =>
	Effect.gen(function* () {
		let batch: Array<{ readonly path: string; readonly bytes: Uint8Array }> = []
		let batchBytes = 0
		const flush = Effect.gen(function* () {
			if (batch.length === 0) {
				return
			}
			const stdin = new Uint8Array(batchBytes)
			let offset = 0
			for (const { bytes } of batch) {
				stdin.set(bytes, offset)
				offset += bytes.byteLength
			}
			const written = yield* sandbox.exec(
				[
					"sh",
					"-c",
					WRITE_FILES,
					"sh",
					...batch.flatMap(({ path, bytes }) => [path, String(bytes.byteLength)]),
				],
				{ stdin },
			)
			if (written.exitCode !== 0) {
				return yield* new SandboxError({
					message: `Could not write mounted files: ${written.stderr.trim()}`,
				})
			}
			batch = []
			batchBytes = 0
		})
		for (const file of files) {
			const { name, path, content } = file
			const stored = typeof content !== "string" && "_tag" in content
			if (stored && content.size > MOUNT_PART_BYTES) {
				yield* writeStored(sandbox, file, content)
				continue
			}
			const bytes = stored ? yield* readPart(name, content, 0, content.size) : toBytes(content)
			if (batch.length === MOUNT_BATCH_FILES || batchBytes + bytes.byteLength > MOUNT_PART_BYTES) {
				yield* flush
			}
			batch.push({ path, bytes })
			batchBytes += bytes.byteLength
		}
		yield* flush
	})

export interface Placed {
	readonly kept: ReadonlyArray<readonly [store: string, path: string, sha256: string | null]>
	readonly outdated: ReadonlyArray<readonly [store: string, path: string]>
	readonly aside: ReadonlyArray<readonly [store: string, folder: string]>
}

const isEmpty = ({ files, folders }: ReadOnlyRoot) => files.length + folders.length === 0
const inMount = (path: string) => path.slice(MOUNT_PARENT.length + 1)

/** Puts the wanted files in the machine's mount folders, sending only those it lacks. */
export const placeMounts = (
	sandbox: Sandbox,
	{ readOnly, memoryRoot, stores, saved, removeEmptyRoots }: Placement,
): Effect.Effect<Placed, SandboxError> => {
	const staging = crypto.randomUUID()
	return Effect.gen(function* () {
		const all: Array<{ readonly name: string; readonly content: MountContent }> = []
		const listed = (root: string, files: ReadonlyArray<FileToPlace>) =>
			files.map(({ relativePath, content, identity }) => {
				all.push({ name: `${root}/${relativePath}`, content })
				return [all.length - 1, relativePath, identity] as const
			})
		const wanted = {
			staging,
			memory_root: inMount(memoryRoot),
			remove: removeEmptyRoots
				? [
						...readOnly.filter(isEmpty).map(({ root }) => root),
						...(stores.length === 0 ? [memoryRoot] : []),
					].map(inMount)
				: [],
			roots: readOnly
				.filter((root) => !isEmpty(root))
				.map(({ root, folders, files }) => ({
					root: inMount(root),
					folders,
					files: listed(root, files),
				})),
			saved: Object.fromEntries(
				saved.map(({ name, hashes }) => [name, Object.fromEntries(hashes)]),
			),
			stores: stores.map(({ name, id, access, files, before, halfPlaced, unsaved, afresh }) => ({
				name,
				id,
				access,
				afresh,
				files: listed(`${memoryRoot}/${name}`, files),
				half_placed: halfPlaced,
				before: before === undefined ? null : Object.fromEntries(before),
				unsaved: unsaved.map(({ path, sha256, stat }) => [path, sha256, stat]),
			})),
		}
		const place = (staged: ReadonlyArray<number>) =>
			sandbox
				.exec(
					[
						"/usr/bin/python3",
						"-I",
						"-X",
						"utf8",
						"-c",
						PLACE_SCRIPT,
						PLACEMENT_FOLDER,
						MOUNT_PARENT,
						AGENT_UNIX_USER,
						String(MAX_MEMORY_CONTENT_BYTES),
					],
					{ stdin: JSON.stringify({ ...wanted, staged }) },
				)
				.pipe(
					Effect.filterOrFail(
						({ exitCode }) => exitCode === 0,
						({ stderr }) =>
							new SandboxError({ message: `Could not place the mounted files: ${stderr.trim()}` }),
					),
					Effect.flatMap(({ stdout }) => decodePlaceAnswer(stdout)),
					Effect.catchTag("SchemaError", () =>
						Effect.fail(new SandboxError({ message: "The machine did not say what it placed." })),
					),
				)
		const staged: Array<number> = []
		// A process may take a file away between two looks, so one more round may be needed.
		for (let round = 0; round < 4; round += 1) {
			const answer = yield* place(staged)
			if (!("need" in answer)) {
				return answer
			}
			yield* sandbox.exec(["mkdir", "-p", "--", `${PLACEMENT_FOLDER}/${staging}`])
			yield* writeFiles(
				sandbox,
				answer.need.flatMap((index) => {
					const file = all[index]
					return file === undefined
						? []
						: [{ ...file, path: `${PLACEMENT_FOLDER}/${staging}/${index}` }]
				}),
			)
			staged.push(...answer.need)
		}
		return yield* new SandboxError({
			message: "The mounted files kept changing while they were put in place.",
		})
	})
}
