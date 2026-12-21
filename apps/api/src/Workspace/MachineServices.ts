import { EnvironmentServiceStatus } from "@checkfu/sdk/Schemas"
import type { EnvironmentConfig } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { AGENT_UNIX_USER, SandboxError } from "../Sandbox/Sandboxes.ts"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"
import { AGENT_PACKAGE_ENV } from "./MachineSetup.ts"
import type { MachineStore } from "./WorkspaceMachine.ts"

const directory = "/tmp/checkfu-services"

// The supervisor owns its process groups. A replacement waits for its lock,
// never signalling a PID read from the agent's writable filesystem.
const supervise = String.raw`
import fcntl, json, os, signal, socket, subprocess, sys, threading, time
from pathlib import Path

root = Path(sys.argv[1])
root.mkdir(mode=0o700, exist_ok=True)
spec = json.load(sys.stdin)
lock = (root / "lock").open("a")
stop = root / "stop"
status = root / "status"
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    stop.touch()
    fcntl.flock(lock, fcntl.LOCK_EX)
stop.unlink(missing_ok=True)
status.unlink(missing_ok=True)
if not spec["services"]:
    sys.exit()

reader, writer = os.pipe()
if os.fork():
    os.close(writer)
    sys.exit(0 if os.read(reader, 1) else 1)
os.close(reader)
os.setsid()
null = os.open("/dev/null", os.O_RDWR)
for fd in range(3):
    os.dup2(null, fd)

def terminate(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.wait()

def ready(probe, options, remaining):
    if "tcp_port" in probe:
        try:
            with socket.create_connection(("127.0.0.1", probe["tcp_port"]), min(.2, remaining)):
                return True
        except OSError:
            return False
    check = subprocess.Popen(["/bin/bash", "-c", probe["command"]], stdout=subprocess.DEVNULL, **options)
    try:
        while not stop.exists() and remaining > 0:
            try:
                return check.wait(timeout=min(.1, remaining)) == 0
            except subprocess.TimeoutExpired:
                remaining -= .1
        return False
    finally:
        terminate(check)

def serve(service, row, initial):
    options = dict(cwd=service.get("cwd", "/"), start_new_session=True, stderr=subprocess.STDOUT,
                   env={**os.environ, **spec["env"], **service.get("env", {})})
    tail = b""
    def drain(stream):
        nonlocal tail
        while data := stream.read1(65536):
            tail = (tail + data)[-1024:]
            row["log_tail"] = tail.decode(errors="replace")
    delay = .25
    while not stop.exists():
        row["state"] = "starting"
        deadline = time.monotonic() + service["ready"]["timeout_seconds"]
        proc = None
        try:
            proc = subprocess.Popen(["/bin/bash", "-c", service["command"]], stdout=subprocess.PIPE, **options)
            output = threading.Thread(target=drain, args=(proc.stdout,), daemon=True)
            output.start()
            while proc.poll() is None and not stop.exists():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                if ready(service["ready"], options, remaining) and proc.poll() is None:
                    row["state"] = "ready"
                    initial.set()
                    while proc.poll() is None and not stop.exists():
                        time.sleep(.1)
                    break
                time.sleep(.1)
            success = proc.poll() == 0
        except (OSError, ValueError) as error:
            row["log_tail"] = str(error)[-1024:]
            success = False
        finally:
            if proc is not None:
                terminate(proc)
                output.join(.2)
        row["state"] = "exited" if success else "failed"
        if service["restart"] == "never" or (success and service["restart"] == "on_failure"):
            initial.set()
            return
        until = time.monotonic() + delay
        while time.monotonic() < until and not stop.exists():
            time.sleep(.1)
        delay = min(30, delay * 2)
        row["restarts"] += 1

rows, workers, pending = [], [], []
for service in spec["services"]:
    row = dict(name=service["name"], state="starting", restarts=0, log_tail="")
    rows.append(row)
    initial = threading.Event()
    pending.append((initial, time.monotonic() + service["ready"]["timeout_seconds"]))
    worker = threading.Thread(target=serve, args=(service, row, initial))
    workers.append(worker)
    worker.start()

previous = None
while not stop.exists():
    done = all(event.is_set() or time.monotonic() >= deadline + .25 for event, deadline in pending)
    payload = json.dumps(rows, ensure_ascii=False)
    if payload != previous:
        temp = root / "next"
        temp.write_text(payload)
        temp.replace(status)
        previous = payload
    if done and writer is not None:
        try:
            os.write(writer, b"1")
        except BrokenPipeError:
            pass
        os.close(writer)
        writer = None
    if writer is None and not any(worker.is_alive() for worker in workers):
        break
    time.sleep(.1)
for worker in workers:
    worker.join()
`

const key = "machine-services"
const record = Schema.decodeUnknownOption(
	Schema.Struct({ incarnation: Schema.String, signature: Schema.String }),
)
const decode = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Array(EnvironmentServiceStatus).check(Schema.isMaxLength(8))),
)

export const startServices = (
	sandbox: Sandbox,
	store: MachineStore,
	config: EnvironmentConfig | null,
	plan: string,
) =>
	Effect.gen(function* () {
		const services = config?.services ?? []
		const current = record(store.get(key))
		const same = current._tag === "Some" && current.value.incarnation === sandbox.incarnation
		if (!same && services.length === 0) {
			return
		}
		const bytes = new TextEncoder().encode(JSON.stringify([plan, services, config?.env]))
		const signature = yield* Effect.promise(async () =>
			Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
				byte.toString(16).padStart(2, "0"),
			).join(""),
		)
		if (same && current.value.signature === signature) {
			return
		}
		const result = yield* sandbox.exec(["/usr/bin/python3", "-I", "-c", supervise, directory], {
			user: AGENT_UNIX_USER,
			env: {
				...AGENT_PACKAGE_ENV,
				HOME: "/home/agent",
				USER: AGENT_UNIX_USER,
				LOGNAME: AGENT_UNIX_USER,
			},
			stdin: JSON.stringify({ services, env: config?.env ?? {} }),
			timeout: (5 + Math.max(0, ...services.map((s) => s.ready.timeout_seconds))) * 1000,
		})
		if (result.exitCode !== 0) {
			return yield* new SandboxError({
				message: "Could not start the environment service supervisor.",
			})
		}
		if (services.length === 0) {
			store.delete(key)
		} else {
			store.put(key, { incarnation: sandbox.incarnation, signature })
		}
	})

export const readServices = (sandbox: Sandbox | undefined, store: MachineStore) =>
	Effect.gen(function* () {
		const current = record(store.get(key))
		if (!sandbox || current._tag === "None" || current.value.incarnation !== sandbox.incarnation) {
			return []
		}
		const result = yield* sandbox.exec(["/usr/bin/head", "-c", "65536", directory + "/status"], {
			user: AGENT_UNIX_USER,
			timeout: 2000,
		})
		const rows = decode(result.stdout)
		return rows._tag === "Some" ? rows.value : []
	}).pipe(Effect.orElseSucceed(() => []))
