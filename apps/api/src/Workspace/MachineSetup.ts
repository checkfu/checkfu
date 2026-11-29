import type { EnvironmentConfig, EnvironmentSetup } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"
import { TIMED_OUT } from "../Sandbox/Sandboxes.ts"
import { runMachineCommand } from "./MachineCommand.ts"
import { isAllowedHost, SETUP_REGISTRY_HOSTS } from "./MachineEgress.ts"

export const SETUP_TIMEOUT_SECONDS = 300
export const SETUP_LOCK = "/var/lock/checkfu-setup"
export const SETUP_STATE = "/var/lib/checkfu-setup"
const TAIL_CHARACTERS = 2000
const TAIL_BYTES = TAIL_CHARACTERS * 4
const KILLED = 137
const STEP = "checkfu-setup-step "
const FAILED = "checkfu-setup-failed "

export type SetupStepName = "start" | "apt" | "npm" | "pip" | "script"

export type SetupOutcome =
	| { readonly ok: true; readonly seconds: number }
	| { readonly ok: false; readonly step: SetupStepName; readonly tail: string }

const managersOf = (setup: EnvironmentSetup | undefined) =>
	(["apt", "npm", "pip"] as const).filter(
		(manager) => (setup?.packages?.[manager] ?? []).length > 0,
	)

export const setupNetworkingProblem = (config: EnvironmentConfig): string | undefined => {
	const network = config.networking
	if (network.type !== "limited" || network.allow_package_managers) {
		return undefined
	}
	const blocked = managersOf(config.setup).filter((manager) =>
		SETUP_REGISTRY_HOSTS[manager].some((host) => !isAllowedHost(network.allowed_hosts, host)),
	)
	return blocked.length === 0
		? undefined
		: `The environment's setup installs ${blocked.join(", ")} packages, but its networking cannot reach ${blocked.flatMap((manager) => SETUP_REGISTRY_HOSTS[manager]).join(", ")}. Set networking.allow_package_managers to true, add those hosts to networking.allowed_hosts, or remove the packages from setup.`
}

const REPORT = [
	`if [ -s "$dir/step" ]; then printf '${STEP}%s\\n' "$(cat "$dir/step")"; fi`,
	`if [ -f "$dir/output" ]; then tail -c ${TAIL_BYTES} "$dir/output"; fi`,
].join("\n")
const COMPACT = `if [ -f "$dir/output" ]; then tail -c ${TAIL_BYTES} "$dir/output" > "$dir/tail" && mv -f "$dir/tail" "$dir/output"; fi`

const DRIVER = [
	'dir=$1; shift; mkdir -p "$dir"',
	`report() { ${REPORT}\n}`,
	`compact() { ${COMPACT}; }`,
	'if [ -f "$dir/status" ]; then report; exit "$(cat "$dir/status")"; fi',
	': > "$dir/output"',
	': > "$dir/step"',
	'exec 3>&1 >>"$dir/output" 2>&1',
	`finish() { compact; printf '%s' "$1" > "$dir/status"; report >&3; exit "$1"; }`,
	`step() { printf '%s' "$1" > "$dir/step"; }`,
	`fail() { printf '\\n${FAILED}%s %s\\n' "$1" "$2"; finish "$2"; }`,
	'n=$1; shift; apt=("${@:1:$n}"); shift "$n"',
	'n=$1; shift; npm=("${@:1:$n}"); shift "$n"',
	'n=$1; shift; pip=("${@:1:$n}"); shift "$n"',
	"script=$1",
	'if [ "${#apt[@]}" -gt 0 ]; then',
	"\tstep apt",
	'\t{ dpkg --configure -a && apt-get update -qq && apt-get install -y -qq --no-install-recommends -- "${apt[@]}"; } 3>&- || fail apt $?',
	"fi",
	'if [ "${#npm[@]}" -gt 0 ]; then',
	"\tstep npm",
	'\tnpm install -g --no-fund --no-audit -- "${npm[@]}" 3>&- || fail npm $?',
	"fi",
	'if [ "${#pip[@]}" -gt 0 ]; then',
	"\tstep pip",
	'\tpython3 -P -m pip install --break-system-packages --no-input --disable-pip-version-check -- "${pip[@]}" 3>&- || fail pip $?',
	"fi",
	'if [ -n "$script" ]; then',
	"\tstep script",
	'\tbash "$script" </dev/null 3>&- || fail script $?',
	"fi",
	"finish 0",
].join("\n")

export const SETUP_DRIVER = DRIVER

export const hasSetup = (setup: EnvironmentSetup | null | undefined): setup is EnvironmentSetup =>
	setup !== null &&
	setup !== undefined &&
	(managersOf(setup).length > 0 || setup.script !== undefined)

export const setupCommand = (
	setup: EnvironmentSetup,
	scriptPath: string,
	stateDirectory: string = SETUP_STATE,
	lock: string = SETUP_LOCK,
): ReadonlyArray<string> => {
	const packages = (manager: "apt" | "npm" | "pip") => {
		const names = setup.packages?.[manager] ?? []
		return [String(names.length), ...names]
	}
	return [
		"flock",
		"-o",
		lock,
		"bash",
		"-c",
		DRIVER,
		"bash",
		stateDirectory,
		...packages("apt"),
		...packages("npm"),
		...packages("pip"),
		setup.script === undefined ? "" : scriptPath,
	]
}

const STEP_NAMES: ReadonlyArray<SetupStepName> = ["start", "apt", "npm", "pip", "script"]
const stepNamed = (name: string | undefined): SetupStepName | undefined =>
	STEP_NAMES.find((step) => step === name)

const linesOf = (text: string): ReadonlyArray<string> => text.split("\n")

const reachedAStep = (output: string): boolean =>
	linesOf(output).some((line) => line.startsWith(STEP))

const lastStep = (output: string): SetupStepName =>
	stepNamed(
		linesOf(output)
			.filter((line) => line.startsWith(STEP))
			.map((line) => line.slice(STEP.length))
			.at(-1),
	) ?? "start"

const tailOf = (output: string): string => {
	const text = linesOf(output)
		.filter((line) => !line.startsWith(STEP) && !line.startsWith(FAILED))
		.join("\n")
		.trim()
	return text.length <= TAIL_CHARACTERS ? text : text.slice(-TAIL_CHARACTERS)
}

export const readSetupResult = (
	result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
	seconds: number,
	limit: number = SETUP_TIMEOUT_SECONDS,
): SetupOutcome => {
	if (result.exitCode === 0) {
		return { ok: true, seconds }
	}
	const output = [result.stdout, result.stderr].filter((part) => part !== "").join("\n")
	const failed = stepNamed(
		linesOf(output)
			.findLast((line) => line.startsWith(FAILED))
			?.slice(FAILED.length)
			.split(" ")[0],
	)
	const tail = tailOf(output)
	if (failed === undefined && (result.exitCode === TIMED_OUT || result.exitCode === KILLED)) {
		return {
			ok: false,
			step: lastStep(output),
			tail: `Setup stopped at its limit of ${limit} seconds.${tail === "" ? "" : `\n${tail}`}`,
		}
	}
	return {
		ok: false,
		step: failed ?? lastStep(output),
		tail: tail === "" ? `Exit code ${result.exitCode}.` : tail,
	}
}

export const runSetup = (
	sandbox: Sandbox,
	setup: EnvironmentSetup,
	options: {
		readonly now: () => number
		readonly seconds?: number
		readonly signal?: AbortSignal
		readonly env?: Readonly<Record<string, string>>
	},
): Effect.Effect<SetupOutcome | undefined> =>
	Effect.gen(function* () {
		const cancelled = () => options.signal?.aborted === true
		if (cancelled()) {
			return undefined
		}
		const started = options.now()
		const limit = options.seconds ?? SETUP_TIMEOUT_SECONDS
		const random = yield* SecureRandom.SecureRandom
		const scriptPath = `/tmp/checkfu-setup-${yield* random.uuidV4()}.sh`
		const attempt = Effect.gen(function* () {
			if (setup.script !== undefined) {
				const written = yield* Effect.result(sandbox.writeFile(scriptPath, setup.script))
				if (written._tag === "Failure") {
					return undefined
				}
			}
			const ran = yield* Effect.result(
				runMachineCommand(
					sandbox,
					setupCommand(setup, scriptPath),
					{
						cwd: "/",
						root: "/workspace",
						seconds: limit,
						bytes: TAIL_BYTES + 1024,
						lines: TAIL_BYTES + 1024,
						env: { ...options.env, DEBIAN_FRONTEND: "noninteractive" },
						killImmediately: true,
					},
					options.signal,
				),
			)
			if (ran._tag === "Failure") {
				return undefined
			}
			if (!ran.success.dispatched) {
				return undefined
			}
			const done = { ...ran.success, stderr: "" }
			const seconds = Math.round((options.now() - started) / 1000)
			if (cancelled() && done.exitCode !== 0) {
				return undefined
			}
			if (done.exitCode === TIMED_OUT || done.exitCode === KILLED) {
				const kept = yield* Effect.result(
					sandbox.exec(["sh", "-c", `dir=$1\n${COMPACT}\n${REPORT}`, "sh", SETUP_STATE], {
						timeout: 5000,
					}),
				)
				const output =
					kept._tag === "Success" && kept.success.exitCode === 0 ? kept.success.stdout : done.stdout
				if (!reachedAStep(output)) {
					return undefined
				}
				return readSetupResult({ ...done, stdout: output }, seconds, limit)
			}
			return readSetupResult(done, seconds, limit)
		})
		return yield* Effect.ensuring(
			attempt,
			setup.script === undefined
				? Effect.void
				: sandbox.exec(["rm", "-f", "--", scriptPath], { timeout: 5000 }).pipe(Effect.ignore),
		)
	}).pipe(Effect.provide(SecureRandom.layerWebCrypto))

export const setupNotice = (outcome: SetupOutcome): string =>
	outcome.ok
		? `[The machine's setup finished in ${outcome.seconds} seconds.]`
		: outcome.step === "start"
			? `[The machine's setup could not start. Its last output:]\n${outcome.tail}`
			: `[The machine's setup failed at ${outcome.step === "script" ? "the setup script" : `the ${outcome.step} packages`}. Later steps did not run. Its last output:]\n${outcome.tail}`
