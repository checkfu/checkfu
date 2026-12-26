import { SETUP_PACKAGE_MANAGERS } from "@checkfu/authoring/environment-setup"
import type { SetupPackageManager } from "@checkfu/authoring/environment-setup"
import type {
	EnvironmentConfig,
	EnvironmentFile,
	EnvironmentPackages,
	EnvironmentSetupStep,
	EnvironmentVariables,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { sha256Hex } from "../Sha256Hex.ts"
import type { Sandbox } from "../Sandbox/Sandboxes.ts"
import { AGENT_UNIX_USER, sandboxCommand, TIMED_OUT } from "../Sandbox/Sandboxes.ts"
import { runMachineCommand } from "./MachineCommand.ts"

export const AGENT_PACKAGE_ENV = {
	PATH: "/home/agent/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
	NPM_CONFIG_PREFIX: "/home/agent/.local",
	/** Bytecode caches stay out of the workspace, where every command would commit them. */
	PYTHONPYCACHEPREFIX: "/home/agent/.cache/pycache",
}
const SETUP_TIMEOUT_SECONDS = 300
export const SETUP_STATE = "/var/lib/checkfu-setup"
export const SETUP_LOCK = `${SETUP_STATE}.lock`
const LOCKED = 'mkdir -p -- "${1%/*}" && exec flock -o "$@"'
const TAIL_CHARACTERS = 2000
const TAIL_BYTES = TAIL_CHARACTERS * 4
const KILLED = 137
const STEP = "checkfu-setup-step "
const FAILED = "checkfu-setup-failed "

export type SetupStepName = "start" | SetupPackageManager | "script"

export type SetupOutcome =
	| { readonly ok: true; readonly seconds: number }
	| { readonly ok: false; readonly step: SetupStepName; readonly tail: string }

export interface MachineSetupPlan {
	readonly packages?: EnvironmentPackages
	readonly script?: string
	readonly env?: EnvironmentVariables
}

const quoted = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

/**
 * One bash script that runs the steps in order, each in a subshell with its directory and variables,
 * and stops at the first that fails, naming it.
 */
export const setupStepsScript = (steps: ReadonlyArray<EnvironmentSetupStep>): string =>
	steps
		.map((step, index) => {
			const name = `Setup step ${index + 1} of ${steps.length}`
			const exports = Object.entries(step.env ?? {}).map(
				([key, value]) => `export ${key}=${quoted(value)}`,
			)
			return [
				"(",
				`\tcd -- ${quoted(step.cwd ?? "/")} || exit $?`,
				...exports.map((line) => `\t${line}`),
				`\tbash -c ${quoted(step.command)}`,
				`) || { code=$?; printf '%s failed with exit code %s.\\n' ${quoted(name)} "$code" >&2; exit "$code"; }`,
			].join("\n")
		})
		.join("\n")

const base64Of = (text: string) => {
	let binary = ""
	for (const byte of new TextEncoder().encode(text)) {
		binary += String.fromCodePoint(byte)
	}
	return btoa(binary)
}

/** Bash that writes the environment's files, each through base64 so any text arrives exactly. */
export const setupFilesScript = (files: ReadonlyArray<EnvironmentFile>): string =>
	files
		.map((file) => {
			const path = quoted(file.path)
			return [
				`mkdir -p -- "$(dirname -- ${path})"`,
				`printf '%s' ${quoted(base64Of(file.content))} | base64 -d > ${path}`,
				`chmod ${file.executable === true ? "755" : "644"} ${path}`,
			]
				.map((line) => `${line} || exit $?`)
				.join("\n")
		})
		.join("\n")

const scriptOf = (config: EnvironmentConfig): string | undefined => {
	const { setup, files } = config
	const run = setup?.steps === undefined ? setup?.script : setupStepsScript(setup.steps)
	if (files === undefined || files.length === 0) {
		return run
	}
	const written = setupFilesScript(files)
	return run === undefined
		? written
		: setup?.steps === undefined
			? `${written}\nbash -c ${quoted(run)}`
			: `${written}\n${run}`
}

export const machineSetupOf = (
	config: EnvironmentConfig | null | undefined,
): MachineSetupPlan | null => {
	if (config === null || config === undefined) {
		return null
	}
	const script = scriptOf(config)
	return {
		...(config.packages === undefined ? {} : { packages: config.packages }),
		...(script === undefined ? {} : { script }),
		...(config.env === undefined || Object.keys(config.env).length === 0
			? {}
			: { env: config.env }),
	}
}

const managersOf = (plan: MachineSetupPlan | undefined) =>
	SETUP_PACKAGE_MANAGERS.filter((manager) => (plan?.packages?.[manager] ?? []).length > 0)

const REPORT = [
	`if [ -s "$dir/step" ]; then printf '${STEP}%s\\n' "$(cat "$dir/step")"; fi`,
	`if [ -f "$dir/output" ]; then tail -c ${TAIL_BYTES} "$dir/output"; fi`,
].join("\n")
const COMPACT = `if [ -f "$dir/output" ]; then tail -c ${TAIL_BYTES} "$dir/output" > "$dir/tail" && mv -f "$dir/tail" "$dir/output"; fi`

const dropPrivileges = sandboxCommand([], { user: AGENT_UNIX_USER }).join(" ")
const DRIVER = [
	'safe() { if [ -e /etc/ld.so.preload ] || [ -L /etc/ld.so.preload ]; then echo "Unsupported ld.so.preload" >&2; return 1; fi; }',
	"safe || exit 1",
	'dir=$1; plan=$2; shift 2; mkdir -p "$dir"',
	`report() { ${REPORT}\n}`,
	`compact() { ${COMPACT}; }`,
	'if [ -f "$dir/status" ] && [ "$(cat "$dir/plan" 2>/dev/null)" = "$plan" ]; then report; exit "$(cat "$dir/status")"; fi',
	'rm -f -- "$dir/status"; printf \'%s\' "$plan" > "$dir/plan"',
	': > "$dir/output"',
	': > "$dir/step"',
	'exec 3>&1 >>"$dir/output" 2>&1',
	`finish() { compact; printf '%s' "$1" > "$dir/status"; report >&3; exit "$1"; }`,
	`step() { printf '%s' "$1" > "$dir/step"; }`,
	`fail() { printf '\\n${FAILED}%s %s\\n' "$1" "$2"; finish "$2"; }`,
	'n=$1; shift; apt=("${@:1:$n}"); shift "$n"',
	'n=$1; shift; npm=("${@:1:$n}"); shift "$n"',
	'n=$1; shift; pip=("${@:1:$n}"); shift "$n"',
	'n=$1; shift; cargo=("${@:1:$n}"); shift "$n"',
	'n=$1; shift; go=("${@:1:$n}"); shift "$n"',
	"script=$1",
	'strip() { safe && find / -xdev -cnewer "$dir/plan" -type f -perm /6000 -execdir chmod ug-s -- {} +; }',
	"vars=()",
	'for key in "${!CHECKFU_SETUP_VAR_@}"; do vars+=("${key#CHECKFU_SETUP_VAR_}=${!key}"); unset "$key"; done',
	'install() { dpkg --configure -a && apt-get update -qq && apt-get install -y -qq --no-install-recommends -- "$@"; code=$?; strip || return 1; return "$code"; }',
	'if [ "${#apt[@]}" -gt 0 ]; then',
	" step apt",
	' install "${apt[@]}" 3>&- || fail apt $?',
	"fi",
	'if [ "${#cargo[@]}" -gt 0 ] && ! command -v cargo >/dev/null; then',
	" step cargo",
	" install cargo 3>&- || fail cargo $?",
	"fi",
	'if [ "${#go[@]}" -gt 0 ] && ! command -v go >/dev/null; then',
	" step go",
	" install golang-go 3>&- || fail go $?",
	"fi",
	"agent() { " +
		dropPrivileges +
		' env -- HOME=/home/agent USER=agent LOGNAME=agent PATH="/home/agent/.local/bin:$PATH" NPM_CONFIG_PREFIX=/home/agent/.local "${vars[@]}" "$@" 3>&-; }',
	'if [ "${#npm[@]}" -gt 0 ]; then',
	" step npm",
	' agent npm install -g --no-fund --no-audit -- "${npm[@]}" || fail npm $?',
	"fi",
	'if [ "${#pip[@]}" -gt 0 ]; then',
	" step pip",
	' agent python3 -P -m pip install --user --break-system-packages --no-input --disable-pip-version-check -- "${pip[@]}" || fail pip $?',
	"fi",
	'if [ "${#cargo[@]}" -gt 0 ]; then',
	" step cargo",
	' agent cargo install --locked --root /home/agent/.local "${cargo[@]}" || fail cargo $?',
	"fi",
	'if [ "${#go[@]}" -gt 0 ]; then',
	" step go",
	' for module in "${go[@]}"; do agent GOBIN=/home/agent/.local/bin go install "$module" || fail go $?; done',
	"fi",
	'if [ -n "$script" ]; then',
	" step script",
	' agent bash "$script" </dev/null; code=$?; if [ "$code" -ne 0 ]; then strip; fail script "$code"; fi',
	"fi",
	"strip || fail start 1",
	"finish 0",
].join("\n")

export const SETUP_DRIVER = DRIVER

/** A digest of what setup installs and runs and the variables it runs with, so a machine can tell when an environment update changed it. */
export const setupPlanDigest = async (
	setup: MachineSetupPlan | null | undefined,
): Promise<string> => {
	if (!hasSetup(setup)) {
		return ""
	}
	const canonical = JSON.stringify([
		"agent-v1",
		SETUP_PACKAGE_MANAGERS.map((manager) => setup.packages?.[manager] ?? []),
		setup.script ?? null,
		Object.entries(setup.env ?? {}).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
	])
	return sha256Hex(canonical)
}

export const hasSetup = (setup: MachineSetupPlan | null | undefined): setup is MachineSetupPlan =>
	setup !== null &&
	setup !== undefined &&
	(managersOf(setup).length > 0 || setup.script !== undefined)

export const setupCommand = (
	plan: MachineSetupPlan,
	scriptPath: string,
	planDigest: string,
	stateDirectory: string = SETUP_STATE,
	lock: string = SETUP_LOCK,
): ReadonlyArray<string> => {
	const packages = (manager: SetupPackageManager) => {
		const names = plan.packages?.[manager] ?? []
		return [String(names.length), ...names]
	}
	return [
		"bash",
		"-c",
		LOCKED,
		"bash",
		lock,
		"bash",
		"-c",
		DRIVER,
		"bash",
		stateDirectory,
		planDigest,
		...packages("apt"),
		...packages("npm"),
		...packages("pip"),
		...packages("cargo"),
		...packages("go"),
		plan.script === undefined ? "" : scriptPath,
	]
}

const STEP_NAMES: ReadonlyArray<SetupStepName> = ["start", ...SETUP_PACKAGE_MANAGERS, "script"]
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

// A shorter value, like 1 or true, is no secret, and hiding it makes the output unreadable.
const SHORTEST_HIDDEN_VALUE = 6

const hiddenValues = (env: Readonly<Record<string, string>>) =>
	Object.values(env).filter((value) => value.length >= SHORTEST_HIDDEN_VALUE)

/** Hides the values of an environment's variables, the longest first, so that one inside another leaves no rest. */
export const hideValues = (text: string, env: Readonly<Record<string, string>>): string =>
	hiddenValues(env)
		.toSorted((a, b) => b.length - a.length)
		.reduce((clean, value) => clean.replaceAll(value, "[redacted]"), text)

/** Output can start inside a value: drops the rest of it, and any whole value that begins in that rest. */
const withoutSplitStart = (output: string, values: ReadonlyArray<string>): string => {
	const text = output.replace(/^\uFFFD+/u, "")
	let split = 0
	for (const value of values) {
		for (let length = Math.min(value.length, text.length); length > split; length -= 1) {
			if (text.startsWith(value.slice(-length))) {
				split = length
			}
		}
	}
	for (let from = 0; from < split; from += 1) {
		for (const value of values) {
			if (text.startsWith(value, from)) {
				split = Math.max(split, from + value.length)
			}
		}
	}
	return text.slice(split)
}

const reversed = (text: string) => Array.from(text).toReversed().join("")

const withoutSplitEnd = (output: string, values: ReadonlyArray<string>): string =>
	reversed(withoutSplitStart(reversed(output), values.map(reversed)))

const tailOf = (
	output: string,
	characters: number,
	env: Readonly<Record<string, string>>,
	stopped: boolean,
): string => {
	const lines = linesOf(output)
		.filter((line) => !line.startsWith(STEP) && !line.startsWith(FAILED))
		.join("\n")
	const values = hiddenValues(env)
	const cut = new TextEncoder().encode(output).length >= TAIL_BYTES
	const started = cut ? withoutSplitStart(lines, values) : lines
	const whole = stopped ? withoutSplitEnd(started, values) : started
	// Before the cut below, which could leave the end of a value.
	const text = hideValues(whole, env).trim()
	if (text.length <= characters) {
		return text
	}
	const start = text.length - characters
	const splitsPair = (text.codePointAt(start - 1) ?? 0) > 0xff_ff
	return text.slice(splitsPair ? start + 1 : start)
}

export const readSetupResult = (
	result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
	seconds: number,
	limit: number = SETUP_TIMEOUT_SECONDS,
	characters = TAIL_CHARACTERS,
	env: Readonly<Record<string, string>> = {},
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
	const stopped =
		failed === undefined && (result.exitCode === TIMED_OUT || result.exitCode === KILLED)
	const tail = tailOf(output, characters, env, stopped)
	if (stopped) {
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
	setup: MachineSetupPlan,
	options: {
		readonly now: () => number
		readonly tailCharacters?: number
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
		const variables = { ...setup.env, ...options.env }
		const random = yield* SecureRandom.SecureRandom
		const scriptPath = `/tmp/checkfu-setup-${yield* random.uuidV4()}.sh`
		const planDigest = yield* Effect.promise(() => setupPlanDigest(setup))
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
					setupCommand(setup, scriptPath, planDigest),
					{
						cwd: "/",
						root: "/workspace",
						seconds: limit,
						headBytes: 0,
						tailBytes: TAIL_BYTES + 1024,
						lines: TAIL_BYTES + 1024,
						markStderr: false,
						// Do not expose user-controlled shell or loader settings to the privileged driver.
						env: {
							...Object.fromEntries(
								Object.entries(variables).map(([name, value]) => [
									"CHECKFU_SETUP_VAR_" + name,
									value,
								]),
							),
							DEBIAN_FRONTEND: "noninteractive",
						},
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
				return readSetupResult(
					{ ...done, stdout: output },
					seconds,
					limit,
					options.tailCharacters,
					variables,
				)
			}
			return readSetupResult(done, seconds, limit, options.tailCharacters, variables)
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
			: `[The machine's setup failed at ${outcome.step === "script" ? "the setup script" : `the ${outcome.step} packages`}. Later setup steps did not run. Its last output:]\n${outcome.tail}`
