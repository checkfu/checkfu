import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Schedule from "effect/Schedule"
import { Sandboxes, TIMED_OUT } from "../../src/Sandbox/Sandboxes.ts"
import type { ExecResult, Sandbox, SandboxError } from "../../src/Sandbox/Sandboxes.ts"

class ContractBroken extends Data.TaggedError("ContractBroken")<{
	readonly message: string
}> {}

type Checked = Effect.Effect<void, ContractBroken | SandboxError, Sandboxes>

export interface SandboxesClause {
	readonly name: string
	readonly check: (key: string) => Checked
}

const holds = (condition: boolean, message: string): Effect.Effect<void, ContractBroken> =>
	condition ? Effect.void : Effect.fail(new ContractBroken({ message }))

const exits = (result: ExecResult, exitCode: number, stdout: string, stderr = "") =>
	holds(
		result.exitCode === exitCode && result.stdout === stdout && result.stderr === stderr,
		`expected exit ${exitCode} with ${JSON.stringify({ stdout, stderr })}, got exit ${result.exitCode} with ${JSON.stringify({ stdout: result.stdout, stderr: result.stderr })}`,
	)

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean =>
	left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index])

const refused = <A>(call: Effect.Effect<A, SandboxError>, what: string) =>
	Effect.matchEffect(call, {
		onFailure: () => Effect.void,
		onSuccess: () => Effect.fail(new ContractBroken({ message: `${what} should fail` })),
	})

const inMachine = (key: string, use: (sandbox: Sandbox) => Checked): Checked =>
	Effect.gen(function* () {
		const sandboxes = yield* Sandboxes
		yield* Effect.ensuring(
			Effect.flatMap(sandboxes.open(key), use),
			Effect.ignore(sandboxes.remove(key)),
		)
	})

const patterned = (length: number): Uint8Array =>
	Uint8Array.from({ length }, (_, index) => (index * 31 + (index >> 8) * 7) % 256)

const processMarker = "/tmp/checkfu-contract-process"
const projectHome = "/tmp/contract/project home"
const printHome = ["sh", "-c", String.raw`printf "%s\n" "$HOME"`]
const directProcess = String.raw`awk '{ print $1, $22 }' "/proc/$$/stat" > "$1.tmp" && mv "$1.tmp" "$1" && exec sleep 60`
const matchesProcess = String.raw`[ -r "/proc/$1/stat" ] || exit 1
awk -v started="$2" '$3 != "Z" && $22 == started { found = 1 } END { exit !found }' "/proc/$1/stat" 2>/dev/null`

export const sandboxesContract: ReadonlyArray<SandboxesClause> = [
	{
		name: "opening a running machine again returns the same machine",
		check: (key) =>
			inMachine(key, (first) =>
				Effect.gen(function* () {
					yield* first.writeFile("/tmp/contract/mark", "kept")
					const again = yield* (yield* Sandboxes).open(key)
					yield* holds(
						again.incarnation === first.incarnation,
						`incarnation changed from ${first.incarnation} to ${again.incarnation}`,
					)
					yield* holds(
						(yield* again.readTextFile("/tmp/contract/mark")) === "kept",
						"the second handle does not see the first handle's file",
					)
				}),
			),
	},
	{
		name: "independent keys keep their files and lifecycles separate",
		check: (key) => {
			const other = `${key}-other`
			const marker = "/workspace/contract-owner"
			return inMachine(key, (first) =>
				inMachine(other, (second) =>
					Effect.gen(function* () {
						const sandboxes = yield* Sandboxes
						yield* first.writeFile(marker, key)
						yield* second.writeFile(marker, other)
						const checkMarker = (owner: Sandbox, expected: string) =>
							Effect.flatMap(owner.readTextFile(marker), (found) =>
								holds(found === expected, `expected marker ${expected}, got ${found}`),
							)
						yield* checkMarker(yield* sandboxes.open(key), key)
						yield* checkMarker(yield* sandboxes.open(other), other)
						yield* sandboxes.remove(key)
						const replacement = yield* sandboxes.open(key)
						yield* exits(yield* replacement.exec(["test", "-e", marker]), 1, "")
						yield* checkMarker(second, other)
						yield* checkMarker(yield* sandboxes.open(other), other)
					}),
				),
			)
		},
	},
	{
		name: "the next open after remove is a new, empty machine",
		check: (key) =>
			inMachine(key, (first) =>
				Effect.gen(function* () {
					const sandboxes = yield* Sandboxes
					yield* first.writeFile("/workspace/contract-mark", "gone")
					yield* sandboxes.remove(key)
					const next = yield* sandboxes.open(key)
					yield* holds(
						next.incarnation !== first.incarnation,
						`a replaced machine kept incarnation ${first.incarnation}`,
					)
					yield* exits(yield* next.exec(["test", "-e", "/workspace/contract-mark"]), 1, "")
				}),
			),
	},
	{
		name: "a handle to a removed machine fails instead of reaching its replacement",
		check: (key) =>
			inMachine(key, (first) =>
				Effect.gen(function* () {
					const sandboxes = yield* Sandboxes
					yield* sandboxes.remove(key)
					const replacement = yield* sandboxes.open(key)
					const options = { env: { HOME: projectHome } }
					yield* refused(first.exec(printHome, options), "a command through the old handle")
					yield* exits(yield* replacement.exec(printHome, options), 0, `${projectHome}\n`)
					yield* refused(first.readFile("/etc/hostname"), "a read through the old handle")
					yield* refused(first.writeFile("/tmp/stale", "x"), "a write through the old handle")
				}),
			),
	},
	{
		name: "removing a machine that is not running succeeds",
		check: (key) =>
			Effect.gen(function* () {
				const sandboxes = yield* Sandboxes
				yield* sandboxes.remove(key)
				yield* sandboxes.remove(key)
			}),
	},
	{
		name: "a platform that can tell says a removed machine is gone, and a running one is not",
		check: (key) =>
			inMachine(key, ({ incarnation }) =>
				Effect.gen(function* () {
					const sandboxes = yield* Sandboxes
					if (sandboxes.gone === undefined) {
						return
					}
					yield* holds(!(yield* sandboxes.gone(key, incarnation)), "a running machine is gone")
					yield* sandboxes.remove(key)
					yield* holds(yield* sandboxes.gone(key, incarnation), "a removed machine still runs")
					yield* sandboxes.open(key)
					yield* holds(yield* sandboxes.gone(key, incarnation), "its replacement passes for it")
				}),
			),
	},
	{
		name: "files are written and read back byte for byte, creating their directories",
		check: (key) =>
			inMachine(key, (sandbox) =>
				Effect.gen(function* () {
					const everyByte = Uint8Array.from({ length: 256 }, (_, index) => index)
					yield* sandbox.writeFile("/tmp/contract/a/b/every-byte", everyByte)
					yield* holds(
						sameBytes(yield* sandbox.readFile("/tmp/contract/a/b/every-byte"), everyByte),
						"every byte value did not round-trip",
					)
					const large = patterned(3 * 1024 * 1024 + 17)
					yield* sandbox.writeFile("/tmp/contract/large", large)
					yield* holds(
						sameBytes(yield* sandbox.readFile("/tmp/contract/large"), large),
						"a 3 MiB file did not round-trip",
					)
					yield* sandbox.writeFile("/tmp/contract/large", "short")
					yield* holds(
						(yield* sandbox.readTextFile("/tmp/contract/large")) === "short",
						"overwriting with shorter content left the old tail",
					)
					yield* sandbox.writeFile("/tmp/contract/empty", new Uint8Array())
					yield* holds(
						(yield* sandbox.readFile("/tmp/contract/empty")).byteLength === 0,
						"an empty file was not empty",
					)
					const text = "héllo ☃ \u{1F600}\n"
					yield* sandbox.writeFile("/tmp/contract/text", text)
					yield* holds(
						(yield* sandbox.readTextFile("/tmp/contract/text")) === text,
						"UTF-8 text did not round-trip",
					)
				}),
			),
	},
	{
		name: "reading a missing file and writing over a directory fail",
		check: (key) =>
			inMachine(key, (sandbox) =>
				Effect.gen(function* () {
					yield* refused(sandbox.readFile("/tmp/contract/missing"), "reading a missing file")
					yield* sandbox.writeFile("/tmp/contract/dir/inside", "x")
					yield* refused(sandbox.writeFile("/tmp/contract/dir", "x"), "writing over a directory")
				}),
			),
	},
	{
		name: "a command string runs through a shell and an argument list does not",
		check: (key) =>
			inMachine(key, (sandbox) =>
				Effect.gen(function* () {
					yield* exits(yield* sandbox.exec("echo $((1 + 2)) | tr 3 4"), 0, "4\n")
					yield* exits(yield* sandbox.exec(["echo", "$((1 + 2))", "|", "x"]), 0, "$((1 + 2)) | x\n")
				}),
			),
	},
	{
		name: "a command reports its exit code, standard output and standard error apart",
		check: (key) =>
			inMachine(key, (sandbox) =>
				Effect.gen(function* () {
					yield* exits(yield* sandbox.exec("echo out; echo err >&2; exit 7"), 7, "out\n", "err\n")
					yield* exits(yield* sandbox.exec(["false"]), 1, "")
				}),
			),
	},
	{
		name: "a command runs in the asked directory, with the asked environment and input",
		check: (key) =>
			inMachine(key, (sandbox) =>
				Effect.gen(function* () {
					yield* sandbox.writeFile("/tmp/contract/cwd/.keep", "")
					yield* sandbox.writeFile(`${projectHome}/.keep`, "")
					const original = yield* sandbox.exec(printHome)
					yield* holds(original.exitCode === 0, "could not read the default home")
					yield* exits(
						yield* sandbox.exec(String.raw`pwd; printf "%s\n" "$CONTRACT_VALUE" "$HOME"`, {
							cwd: "/tmp/contract/cwd",
							env: { CONTRACT_VALUE: "a b'c", HOME: projectHome },
						}),
						0,
						`/tmp/contract/cwd\na b'c\n${projectHome}\n`,
					)
					yield* exits(yield* sandbox.exec(printHome, { env: { HOME: "" } }), 0, "\n")
					const reopened = yield* (yield* Sandboxes).open(key)
					yield* holds(
						reopened.incarnation === sandbox.incarnation,
						"the default home changed machine identity",
					)
					yield* exits(yield* reopened.exec(printHome), 0, original.stdout)
					yield* exits(yield* sandbox.exec(["cat"], { stdin: "from stdin\n" }), 0, "from stdin\n")
					const bytes = patterned(70_000)
					yield* exits(
						yield* sandbox.exec(["wc", "-c"], { stdin: bytes }),
						0,
						`${bytes.byteLength}\n`,
					)
				}),
			),
	},
	{
		name: `a command past its timeout is stopped with exit ${TIMED_OUT}`,
		check: (key) =>
			inMachine(key, (sandbox) =>
				Effect.scoped(
					Effect.gen(function* () {
						const command = Effect.timed(
							sandbox.exec(["sh", "-c", directProcess, "direct-process", processMarker], {
								timeout: "8 seconds",
							}),
						)
						const running = yield* Effect.forkScoped(command)
						const readMarker = sandbox
							.readTextFile(processMarker)
							.pipe(Effect.retry({ times: 20, schedule: Schedule.spaced("100 millis") }))
						const identity = (yield* readMarker).trim()
						yield* holds(
							/^\d+ \d+$/u.test(identity),
							"the direct process did not report its identity",
						)
						const observe = ["sh", "-c", matchesProcess, "observe", ...identity.split(" ")]
						yield* exits(yield* sandbox.exec(observe), 0, "")
						const [took, result] = yield* Fiber.join(running)
						yield* holds(
							result.exitCode === TIMED_OUT,
							`a timed-out command exited ${result.exitCode}, expected ${TIMED_OUT}`,
						)
						yield* holds(
							Duration.isLessThan(took, Duration.seconds(30)),
							`an 8 second timeout took ${Duration.format(took)}`,
						)
						const checkExited = Effect.gen(function* () {
							const result = yield* sandbox.exec(observe)
							yield* exits(result, 1, "")
						})
						yield* checkExited.pipe(
							Effect.retry({ times: 10, schedule: Schedule.spaced("100 millis") }),
						)
						yield* exits(yield* sandbox.exec(["echo", "after"]), 0, "after\n")
					}),
				),
			),
	},
]
