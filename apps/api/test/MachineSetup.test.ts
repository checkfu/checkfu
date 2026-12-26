import { spawnSync } from "node:child_process"
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { EnvironmentConfig } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { afterEach, describe, expect, it } from "vitest"
import type { ExecOptions, ExecResult, Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { SandboxError, TIMED_OUT } from "../src/Sandbox/Sandboxes.ts"
import { setupNetworkingProblem } from "@checkfu/authoring/environment-setup"
import { planDigest } from "../src/Workspace/EnvironmentLayers.ts"
import { PACKAGE_REGISTRY_HOSTS, SETUP_REGISTRY_HOSTS } from "../src/Workspace/MachineEgress.ts"
import {
	SETUP_DRIVER,
	SETUP_LOCK,
	SETUP_STATE,
	machineSetupOf,
	readSetupResult,
	setupFilesScript,
	setupStepsScript,
	runSetup,
	setupCommand,
	setupNotice,
	setupPlanDigest,
} from "../src/Workspace/MachineSetup.ts"

const decodeConfig = Schema.decodeUnknownResult(EnvironmentConfig)

const configWith = (fields: { readonly packages?: unknown; readonly setup?: unknown }) => ({
	type: "cloud",
	networking: { type: "unrestricted" },
	...fields,
})

describe("an environment's variables in its setup", () => {
	it("carries the variables into the setup plan, and a change of them into the layer's digest", async () => {
		const plan = machineSetupOf({
			type: "cloud",
			networking: { type: "unrestricted" },
			packages: { npm: ["typescript"] },
			env: { B: "2", A: "1" },
		})
		expect(plan).toEqual({ packages: { npm: ["typescript"] }, env: { B: "2", A: "1" } })
		expect(
			machineSetupOf({ type: "cloud", networking: { type: "unrestricted" }, env: {} }),
		).toEqual({})
		const bare = { packages: { npm: ["typescript"] } }
		const digest = await planDigest(bare)
		expect(await planDigest({ ...bare, env: { A: "1", B: "2" } })).toBe(
			await planDigest({ ...bare, env: { B: "2", A: "1" } }),
		)
		expect(await planDigest({ ...bare, env: { A: "1" } })).not.toBe(digest)
		expect(await planDigest({ ...bare, env: { A: "1" } })).not.toBe(
			await planDigest({ ...bare, env: { A: "2" } }),
		)
	})
})

describe("an environment's setup steps", () => {
	it("runs each step in its directory with its variables, and stops at the first that fails, naming it", () => {
		const root = mkdtempSync(join(tmpdir(), "checkfu-steps-"))
		try {
			const script = setupStepsScript([
				{ command: "mkdir -p app && printf one > app/log", cwd: root },
				{
					command: `printf ' %s %s %s' "$PWD" "$GREETING" "$SHARED" >> log`,
					cwd: `${root}/app`,
					env: { GREETING: "it's $HOME" },
				},
				{ command: "exit 7" },
				{ command: `printf never >> ${root}/app/log` },
			])
			const ran = spawnSync("bash", ["-c", script], {
				encoding: "utf8",
				env: { ...process.env, SHARED: "from the environment" },
			})
			expect(ran.status).toBe(7)
			expect(ran.stderr).toContain("Setup step 3 of 4 failed with exit code 7.")
			expect(readFileSync(join(root, "app", "log"), "utf8")).toBe(
				`one ${root}/app it's $HOME from the environment`,
			)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("takes steps or a script, not both, and makes the steps the setup's script", () => {
		const steps = [{ command: "make", cwd: "/workspace/app" }]
		expect(decodeConfig(configWith({ setup: { steps } }))._tag).toBe("Success")
		expect(decodeConfig(configWith({ setup: { steps, script: "make" } }))._tag).toBe("Failure")
		expect(
			decodeConfig(configWith({ setup: { steps: [{ command: "make", cwd: "app" }] } }))._tag,
		).toBe("Failure")
		expect(
			decodeConfig(
				configWith({ setup: { steps: Array.from({ length: 51 }, () => ({ command: "true" })) } }),
			)._tag,
		).toBe("Failure")
		expect(
			machineSetupOf({ type: "cloud", networking: { type: "unrestricted" }, setup: { steps } }),
		).toEqual({ script: setupStepsScript(steps) })
	})
})

describe("an environment's files", () => {
	it("writes each file's exact text and mode before the steps run", () => {
		const root = mkdtempSync(join(tmpdir(), "checkfu-files-"))
		try {
			const content = "name = 'café'\n$HOME `x` \\n\n"
			const config = {
				type: "cloud" as const,
				networking: { type: "unrestricted" as const },
				files: [
					{ path: `${root}/etc/app/config.toml`, content },
					{ path: `${root}/bin/hello`, content: "#!/bin/sh\necho hi\n", executable: true },
				],
				setup: { steps: [{ command: `cat ${root}/etc/app/config.toml > ${root}/seen` }] },
			}
			const plan = machineSetupOf(config)
			const ran = spawnSync("bash", ["-c", plan?.script ?? ""], { encoding: "utf8" })
			expect(ran.status, ran.stderr).toBe(0)
			expect(readFileSync(join(root, "etc/app/config.toml"), "utf8")).toBe(content)
			expect(readFileSync(join(root, "seen"), "utf8")).toBe(content)
			expect(spawnSync(join(root, "bin/hello"), { encoding: "utf8" }).stdout).toBe("hi\n")
			expect(statSync(join(root, "etc/app/config.toml")).mode & 0o777).toBe(0o644)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it("leaves a setup without files as it was, and refuses files over the limits", () => {
		const bare = { type: "cloud" as const, networking: { type: "unrestricted" as const } }
		expect(machineSetupOf({ ...bare, setup: { script: "make" } })).toEqual({ script: "make" })
		expect(machineSetupOf({ ...bare, files: [{ path: "/etc/a", content: "a" }] })).toEqual({
			script: setupFilesScript([{ path: "/etc/a", content: "a" }]),
		})
		const big = "x".repeat(262_144)
		for (const files of [
			[{ path: "etc/a", content: "a" }],
			[{ path: "/etc/", content: "a" }],
			[
				{ path: "/etc/a", content: "a" },
				{ path: "/etc/a", content: "b" },
			],
			[{ path: "/etc/a", content: `${big}x` }],
			Array.from({ length: 5 }, (_, index) => ({ path: `/etc/${index}`, content: big })),
		]) {
			expect(decodeConfig({ ...bare, files })._tag).toBe("Failure")
		}
		expect(decodeConfig({ ...bare, files: [{ path: "/etc/a", content: big }] })._tag).toBe(
			"Success",
		)
	})
})

describe("environment setup contract", () => {
	it("accepts pinned apt packages, cargo crates and go packages with exact versions", () => {
		for (const packages of [
			{ apt: ["ripgrep=14.1.1-1", "libssl3=3.0.15-1~deb12u1"] },
			{ cargo: ["ripgrep", "just@1.36.0"] },
			{ go: ["golang.org/x/tools/gopls@v0.16.2"] },
		]) {
			expect(decodeConfig(configWith({ packages }))._tag).toBe("Success")
		}
		for (const packages of [
			{ apt: ["ripgrep="] },
			{ cargo: ["--git"] },
			{ cargo: ["just@latest"] },
			{ go: ["golang.org/x/tools/gopls"] },
			{ go: ["golang.org/x/tools/gopls@latest"] },
			{ go: ["./cmd@v1.0.0"] },
		]) {
			expect(decodeConfig(configWith({ packages }))._tag, JSON.stringify(packages)).toBe("Failure")
		}
	})

	it("accepts registry names, exact versions and a script", () => {
		expect(
			decodeConfig(
				configWith({
					packages: {
						apt: ["ripgrep", "libssl-dev", "g++", "libstdc++6"],
						npm: ["@scope/cli@1.2.3", "typescript", "vercel@39.1.0-beta.2"],
						pip: ["httpie==3.2.4", "requests[socks]", "black"],
					},
					setup: { script: "gh --version" },
				}),
			)._tag,
		).toBe("Success")
	})

	it.each([
		["apt", "; rm -rf /"],
		["apt", "$(curl evil.example)"],
		["apt", "-o"],
		["apt", "ripgrep-"],
		["apt", "-ripgrep"],
		["npm", "cli && rm -rf /"],
		["npm", "./local"],
		["npm", "../package"],
		["npm", "/abs/path"],
		["npm", String.raw`dir\pkg`],
		["npm", ".hidden"],
		["npm", "pkg.tgz"],
		["npm", "pkg.tar.gz"],
		["npm", "pkg@^1.0.0"],
		["npm", "pkg@~1.0.0"],
		["npm", "pkg@*"],
		["npm", "pkg@1.x"],
		["npm", "pkg@>=1 <2"],
		["npm", "-g"],
		["pip", "requests; rm -rf /"],
		["pip", "-e"],
		["pip", "./local"],
		["pip", "dir/pkg"],
		["pip", "pkg.whl"],
		["pip", "pkg.zip"],
		["pip", "pkg.tar.bz2"],
		["pip", "pkg.tbz"],
		["pip", "pkg.tbz2"],
		["pip", "pkg.tar.xz"],
		["pip", "pkg.txz"],
		["pip", "pkg.tgz"],
		["pip", "pkg.egg"],
		["npm", "pkg.egg"],
		["pip", "requests>=2"],
		["pip", "requests~=2.0"],
		["pip", "$(whoami)"],
	])("refuses the %s package %s", (manager, name) => {
		expect(decodeConfig(configWith({ packages: { [manager]: [name] } }))._tag).toBe("Failure")
	})

	it("refuses more than 64 packages for one manager and a script over 16 KiB", () => {
		const many = Array.from({ length: 65 }, (_, index) => `pkg${index}`)
		expect(decodeConfig(configWith({ packages: { npm: many } }))._tag).toBe("Failure")
		expect(decodeConfig(configWith({ setup: { script: "x".repeat(16_385) } }))._tag).toBe("Failure")
	})
})

describe("networking for setup", () => {
	const limited = (allow_package_managers: boolean, allowed_hosts: ReadonlyArray<string> = []) => ({
		type: "cloud" as const,
		networking: {
			type: "limited" as const,
			allow_mcp_servers: false,
			allow_package_managers,
			allowed_hosts,
		},
		packages: { pip: ["httpie"], npm: ["typescript"] },
	})

	it("takes each manager's hosts from the package registry list", () => {
		for (const hosts of Object.values(SETUP_REGISTRY_HOSTS)) {
			expect(hosts.length).toBeGreaterThan(0)
			expect(hosts.every((host) => PACKAGE_REGISTRY_HOSTS.includes(host))).toBe(true)
		}
	})

	it("refuses packages whose registries are reachable neither way, naming the missing hosts", () => {
		expect(setupNetworkingProblem(limited(false))).toContain("pypi.org")
		expect(setupNetworkingProblem(limited(false, ["registry.npmjs.org"]))).toContain(
			"files.pythonhosted.org",
		)
		expect(setupNetworkingProblem(limited(false, ["registry.npmjs.org"]))).not.toContain(
			"registry.npmjs.org",
		)
	})

	it("accepts packages whose registries are allowed by host or by the package-manager switch", () => {
		expect(setupNetworkingProblem(limited(true))).toBeUndefined()
		expect(
			setupNetworkingProblem(
				limited(false, ["registry.npmjs.org", "PyPI.org", "files.pythonhosted.org"]),
			),
		).toBeUndefined()
		expect(
			setupNetworkingProblem({
				...limited(false),
				packages: {},
				setup: { script: "echo only a script" },
			}),
		).toBeUndefined()
	})
})

describe("the setup command", () => {
	it("runs all setup steps under one lock, with each name its own argument", () => {
		expect(
			setupCommand(
				{ packages: { apt: ["ripgrep", "jq"], pip: ["httpie==3.2.4"] }, script: "echo" },
				"/tmp/s.sh",
				"digest",
			),
		).toEqual([
			"bash",
			"-c",
			'mkdir -p -- "${1%/*}" && exec flock -o "$@"',
			"bash",
			"/var/lib/checkfu-setup.lock",
			"bash",
			"-c",
			SETUP_DRIVER,
			"bash",
			SETUP_STATE,
			"digest",
			"2",
			"ripgrep",
			"jq",
			"0",
			"1",
			"httpie==3.2.4",
			"0",
			"0",
			"/tmp/s.sh",
		])
	})

	it("reads which step failed, and a run stopped at the limit", () => {
		expect(
			readSetupResult(
				{
					exitCode: 1,
					stdout: "",
					stderr: "checkfu-setup-step npm\nnpm ERR! 404\n\ncheckfu-setup-failed npm 1\n",
				},
				3,
			),
		).toEqual({ ok: false, step: "npm", tail: "npm ERR! 404" })
		for (const exitCode of [TIMED_OUT, 137]) {
			const outcome = readSetupResult(
				{
					exitCode,
					stdout: "Collecting httpie",
					stderr: "checkfu-setup-step apt\ncheckfu-setup-step pip\n",
				},
				600,
			)
			expect(outcome).toMatchObject({ ok: false, step: "pip" })
			expect(outcome.ok === false && outcome.tail).toContain("stopped at its limit of 300 seconds")
			expect(outcome.ok === false && outcome.tail).toContain("Collecting httpie")
		}
		expect(readSetupResult({ exitCode: 0, stdout: "", stderr: "" }, 7)).toEqual({
			ok: true,
			seconds: 7,
		})
		expect(setupNotice({ ok: false, step: "npm", tail: "x" })).toContain(
			"failed at the npm packages",
		)
		expect(
			readSetupResult({ exitCode: 2, stdout: "checkfu-setup-failed script 2\n", stderr: "" }, 0),
		).toEqual({ ok: false, step: "script", tail: "Exit code 2." })
	})

	it.each([
		{ trailing: 1998, keepEmoji: true },
		{ trailing: 1999, keepEmoji: false },
		{ trailing: 2000, keepEmoji: false },
	])("keeps complete characters with $trailing units after an emoji", ({ trailing, keepEmoji }) => {
		const lastOutput = "x".repeat(trailing - 4) + "last"
		const outcome = readSetupResult(
			{
				exitCode: 2,
				stdout: `checkfu-setup-step script\n🧪${lastOutput}\ncheckfu-setup-failed script 2\n`,
				stderr: "",
			},
			0,
		)
		expect(outcome).toEqual({
			ok: false,
			step: "script",
			tail: keepEmoji ? `🧪${lastOutput}` : lastOutput,
		})
		expect(setupNotice(outcome).isWellFormed()).toBe(true)
	})

	it("hides overlapping values whole at both ends of a stopped setup's output", () => {
		const env = { A: "alpha-shared", B: "shared-beta", C: "beta-gamma" }
		const middle = "0".repeat(8000)
		const read = (stdout: string, exitCode: number) =>
			readSetupResult({ exitCode, stdout, stderr: "" }, 5, 5, 9000, env)
		const output = `pha-shared-beta-gamma ${middle} alpha-shared-be`
		const notice = "Setup stopped at its limit of 5 seconds.\n"
		expect(read(output, TIMED_OUT)).toMatchObject({ tail: `${notice}${middle}` })
		expect(read(`${middle} alpha-shared-be`, 2)).toMatchObject({ tail: `${middle} [redacted]-be` })
	})

	it("keeps complete output characters after the timeout notice", () => {
		const lastOutput = "x".repeat(1995) + "last"
		const outcome = readSetupResult(
			{ exitCode: TIMED_OUT, stdout: `checkfu-setup-step script\n🧪${lastOutput}`, stderr: "" },
			5,
			5,
		)
		expect(outcome).toEqual({
			ok: false,
			step: "script",
			tail: `Setup stopped at its limit of 5 seconds.\n${lastOutput}`,
		})
		expect(setupNotice(outcome).isWellFormed()).toBe(true)
	})

	it("says setup could not start when it failed before any step began", () => {
		const outcome = readSetupResult(
			{ exitCode: 1, stdout: "", stderr: "flock: cannot open lock file" },
			0,
		)
		expect(outcome).toEqual({ ok: false, step: "start", tail: "flock: cannot open lock file" })
		expect(setupNotice(outcome)).toContain("setup could not start")
		expect(setupNotice(outcome)).not.toContain("apt")
	})

	it("starts the command from / with the remaining budget and a host timeout past the in-machine one", async () => {
		const ran: Array<{ argv: ReadonlyArray<string>; options: ExecOptions | undefined }> = []
		const written = new Map<string, string>()
		const sandbox: Sandbox = {
			incarnation: "inc-1",
			exec: (command, options) =>
				Effect.sync(() => {
					ran.push({ argv: typeof command === "string" ? [command] : command, options })
					return { exitCode: 0, stdout: "", stderr: "" } satisfies ExecResult
				}),
			readFile: () => Effect.succeed(new Uint8Array()),
			readTextFile: () => Effect.succeed(""),
			writeFile: (path, content) =>
				Effect.sync(() => {
					written.set(path, typeof content === "string" ? content : "")
				}),
		}
		const outcome = await Effect.runPromise(
			runSetup(
				sandbox,
				{
					packages: { npm: ["typescript"] },
					script: "cd /workspace/app",
					env: { NODE_ENV: "test", DEBIAN_FRONTEND: "readline", REPO: "mine" },
				},
				{ now: () => 0, env: { REPO: "credential" } },
			),
		)
		expect(outcome).toEqual({ ok: true, seconds: 0 })
		const [only, cleanup] = ran
		const scriptPath = only?.argv.at(-1) ?? ""
		expect(only?.argv.slice(4, 6)).toEqual(["/", "300"])
		expect(only?.argv.slice(11, 18)).toEqual([
			"KILL",
			"0",
			"0",
			"bash",
			"-c",
			'mkdir -p -- "${1%/*}" && exec flock -o "$@"',
			"bash",
		])
		expect(only?.argv[18]).toBe(SETUP_LOCK)
		expect(written.get(scriptPath)).toBe("cd /workspace/app")
		expect(only?.options).toEqual({
			env: {
				CHECKFU_SETUP_VAR_DEBIAN_FRONTEND: "readline",
				CHECKFU_SETUP_VAR_NODE_ENV: "test",
				CHECKFU_SETUP_VAR_REPO: "credential",
				DEBIAN_FRONTEND: "noninteractive",
			},
			timeout: 330_000,
		})
		expect(cleanup?.argv).toEqual(["rm", "-f", "--", scriptPath])
	})
})

describe("a setup run with no outcome to keep", () => {
	const sandboxWith = (overrides: Partial<Sandbox>): Sandbox => ({
		incarnation: "inc-1",
		exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" } satisfies ExecResult),
		readFile: () => Effect.succeed(new Uint8Array()),
		readTextFile: () => Effect.succeed(""),
		writeFile: () => Effect.void,
		...overrides,
	})
	const runOnce = (sandbox: Sandbox) =>
		Effect.runPromise(runSetup(sandbox, { script: "true" }, { now: () => 0 }))

	it("keeps nothing when the script cannot be written, so the next command tries again", async () => {
		expect(
			await runOnce(
				sandboxWith({
					writeFile: () => Effect.fail(new SandboxError({ message: "storage hiccup" })),
				}),
			),
		).toBeUndefined()
	})

	it("keeps nothing when the command cannot be sent", async () => {
		expect(
			await runOnce(
				sandboxWith({
					exec: (command) =>
						Array.isArray(command) && command[0] === "rm"
							? Effect.succeed({ exitCode: 0, stdout: "", stderr: "" })
							: Effect.fail(new SandboxError({ message: "rpc dropped" })),
				}),
			),
		).toBeUndefined()
	})

	it("keeps nothing when it timed out still waiting for an earlier run's lock", async () => {
		expect(
			await runOnce(
				sandboxWith({
					exec: (command) =>
						Effect.succeed(
							Array.isArray(command) && command[0] === "sh" && command.at(-1) === SETUP_STATE
								? { exitCode: 0, stdout: "", stderr: "" }
								: { exitCode: TIMED_OUT, stdout: "", stderr: "0 0" },
						),
				}),
			),
		).toBeUndefined()
	})

	it("still reports a timeout once a step had started", async () => {
		const outcome = await runOnce(
			sandboxWith({
				exec: (command) =>
					Effect.succeed(
						Array.isArray(command) && command[0] === "sh" && command.at(-1) === SETUP_STATE
							? { exitCode: 0, stdout: "checkfu-setup-step script\nstill building", stderr: "" }
							: { exitCode: TIMED_OUT, stdout: "", stderr: "0 0" },
					),
			}),
		)
		expect(outcome).toMatchObject({ ok: false, step: "script" })
	})
})

const onPath = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0
const hasWrapper = onPath("flock")

describe("the setup driver, run by bash", () => {
	let directory = ""
	afterEach(() => {
		if (directory !== "") {
			const pids = join(directory, "pids")
			if (existsSync(pids)) {
				for (const pid of readFileSync(pids, "utf8")
					.split(/\s+/u)
					.filter((line) => /^\d+$/u.test(line))) {
					spawnSync("kill", ["-KILL", pid], { stdio: "ignore", timeout: 5000 })
				}
			}
			rmSync(directory, { recursive: true, force: true })
		}
	})

	const stubbed = (failing?: string) => {
		directory = realpathSync(mkdtempSync(join(tmpdir(), "checkfu-setup-")))
		const log = join(directory, "log")
		writeFileSync(
			join(directory, "setpriv"),
			`#!/bin/sh
[ "$1" = --reuid=agent ] && [ "$2" = --regid=agent ] && [ "$3" = --init-groups ] && [ "$4" = --no-new-privs ] && [ "$5" = -- ] || exit 1
shift 5
exec "$@"
`,
			{ mode: 0o755 },
		)
		writeFileSync(join(directory, "find"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
		for (const name of ["apt-get", "dpkg", "npm", "python3", "cargo", "go"]) {
			const path = join(directory, name)
			writeFileSync(
				path,
				`#!/bin/sh\n{ printf '%s' "${name}"; for arg in "$@"; do printf '|%s' "$arg"; done; printf '\\n'; } >> "${log}"\n${failing === name ? 'echo "it broke" >&2; exit 3' : "exit 0"}\n`,
			)
			chmodSync(path, 0o755)
		}
		const command = (
			setup: Parameters<typeof setupCommand>[0],
			script: string | undefined,
			options: { readonly state?: string; readonly lock?: string } = {},
		) => {
			const scriptPath = join(directory, `setup-${Math.random().toString(36).slice(2)}.sh`)
			if (script !== undefined) {
				writeFileSync(scriptPath, script)
			}
			return setupCommand(
				setup,
				scriptPath,
				JSON.stringify([setup, script ?? null]),
				options.state ?? join(directory, "state"),
				options.lock ?? join(directory, "lock"),
			)
		}
		const exec = (argv: ReadonlyArray<string>, timeout = 30_000) => {
			const [program = "", ...rest] = argv
			const started = Date.now()
			const result = spawnSync(program, rest, {
				cwd: directory,
				env: { PATH: `${directory}:/usr/local/bin:/usr/bin:/bin`, LOG: log, DIR: directory },
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
				timeout,
				killSignal: "SIGKILL",
			})
			return {
				exitCode: result.status ?? (result.signal === "SIGKILL" ? 137 : -1),
				stdout: result.stdout,
				stderr: result.stderr,
				ms: Date.now() - started,
				calls: existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : [],
			}
		}
		const driverOnly = (argv: ReadonlyArray<string>) => argv.slice(argv.indexOf(SETUP_DRIVER) - 2)
		const lockOnly = () => {
			if (!hasWrapper) {
				const path = join(directory, "flock")
				writeFileSync(path, '#!/bin/sh\n: >> "$2" || exit 1\nshift 2\nexec "$@"\n')
				chmodSync(path, 0o755)
			}
		}
		return { command, exec, driverOnly, lockOnly }
	}

	it("installs apt, then npm, then pip, then runs the script, passing each name literally", () => {
		const { command, exec, driverOnly } = stubbed()
		const odd = "$(touch pwned)"
		const argv = command(
			{
				packages: {
					pip: ["httpie==3.2.4"],
					npm: ["@scope/cli@1.2.3", odd],
					apt: ["ripgrep", "g++"],
				},
				script: "x",
			},
			'echo "script|$(pwd)" >> "$LOG"',
		)
		const result = exec(hasWrapper ? argv : driverOnly(argv))
		expect(result.exitCode).toBe(0)
		expect(result.calls).toEqual([
			"dpkg|--configure|-a",
			"apt-get|update|-qq",
			"apt-get|install|-y|-qq|--no-install-recommends|--|ripgrep|g++",
			`npm|install|-g|--no-fund|--no-audit|--|@scope/cli@1.2.3|${odd}`,
			"python3|-P|-m|pip|install|--user|--break-system-packages|--no-input|--disable-pip-version-check|--|httpie==3.2.4",
			`script|${directory}`,
		])
		expect(existsSync(join(directory, "pwned"))).toBe(false)
		expect(readSetupResult(result, 0)).toEqual({ ok: true, seconds: 0 })
	})

	it("installs cargo crates and then go packages after pip, each go package on its own", () => {
		const { command, exec, driverOnly } = stubbed()
		const argv = command(
			{
				packages: {
					apt: ["ripgrep=14.1.1-1"],
					cargo: ["just@1.36.0", "tokei"],
					go: ["golang.org/x/tools/gopls@v0.16.2", "github.com/acme/cli/cmd/acme@v1.0.0"],
				},
			},
			undefined,
		)
		const result = exec(hasWrapper ? argv : driverOnly(argv))
		expect(readSetupResult(result, 0)).toEqual({ ok: true, seconds: 0 })
		expect(result.calls).toEqual([
			"dpkg|--configure|-a",
			"apt-get|update|-qq",
			"apt-get|install|-y|-qq|--no-install-recommends|--|ripgrep=14.1.1-1",
			"cargo|install|--locked|--root|/home/agent/.local|just@1.36.0|tokei",
			"go|install|golang.org/x/tools/gopls@v0.16.2",
			"go|install|github.com/acme/cli/cmd/acme@v1.0.0",
		])
	})

	it("installs Debian's cargo first when the machine has none, and names the cargo step when it still fails", () => {
		const { command, exec, driverOnly } = stubbed()
		rmSync(join(directory, "cargo"))
		const argv = command(
			{ packages: { cargo: ["tokei"], go: ["golang.org/x/a/b@v1.0.0"] } },
			undefined,
		)
		const result = exec(hasWrapper ? argv : driverOnly(argv))
		const installs = result.calls.filter((call) => call.startsWith("apt-get|install"))
		const hostHasCargo =
			spawnSync("sh", ["-c", "PATH=/usr/local/bin:/usr/bin:/bin command -v cargo"]).status === 0
		if (hostHasCargo) {
			return
		}
		expect(installs).toEqual(["apt-get|install|-y|-qq|--no-install-recommends|--|cargo"])
		expect(readSetupResult(result, 0)).toMatchObject({ ok: false, step: "cargo" })
	})

	it("creates the lock's missing directory before taking the lock", () => {
		const { command, exec, lockOnly } = stubbed()
		lockOnly()
		const lock = join(directory, "run", "lock", "checkfu-setup.lock")
		const result = exec(command({ script: "x" }, 'echo "script" >> "$LOG"', { lock }))
		expect(readSetupResult(result, 0)).toEqual({ ok: true, seconds: 0 })
		expect(result.calls).toEqual(["script"])
		expect(existsSync(lock)).toBe(true)
	})

	it("reaches apt-get for a packages-only setup under the lock", () => {
		const { command, exec, lockOnly } = stubbed()
		lockOnly()
		const result = exec(
			command({ packages: { apt: ["ripgrep"] } }, undefined, {
				lock: join(directory, "missing", "checkfu-setup.lock"),
			}),
		)
		expect(readSetupResult(result, 0)).toEqual({ ok: true, seconds: 0 })
		expect(result.calls).toEqual([
			"dpkg|--configure|-a",
			"apt-get|update|-qq",
			"apt-get|install|-y|-qq|--no-install-recommends|--|ripgrep",
		])
	})

	it("stops at the first failing step and names it", () => {
		const { command, exec, driverOnly } = stubbed("npm")
		const argv = command(
			{ packages: { npm: ["typescript"], pip: ["httpie"] }, script: "x" },
			"echo never",
		)
		const result = exec(hasWrapper ? argv : driverOnly(argv))
		expect(result.calls.map((call) => call.split("|")[0])).toEqual(["npm"])
		expect(readSetupResult(result, 0)).toEqual({ ok: false, step: "npm", tail: "it broke" })
	})

	it("reports a failing script", () => {
		const { command, exec, driverOnly } = stubbed()
		const argv = command({ script: "x" }, 'echo "no such directory: /workspace/repo" >&2; exit 2')
		const result = exec(hasWrapper ? argv : driverOnly(argv))
		expect(readSetupResult(result, 0)).toEqual({
			ok: false,
			step: "script",
			tail: "no such directory: /workspace/repo",
		})
	})

	it("replays a finished run's outcome instead of installing again", () => {
		const { command, exec, driverOnly } = stubbed("npm")
		const setup = { packages: { npm: ["typescript"] } }
		const first = exec(driverOnly(command(setup, undefined)))
		const again = exec(driverOnly(command(setup, undefined)))
		expect(first.calls).toEqual(again.calls)
		expect(readSetupResult(again, 0)).toEqual(readSetupResult(first, 0))
		expect(readSetupResult(again, 0)).toMatchObject({ ok: false, step: "npm" })
	})

	it("keys a setup by its packages, script and variables", async () => {
		const plan = { packages: { npm: ["typescript"] }, script: "x", env: { A: "1", B: "2" } }
		const digest = await setupPlanDigest(plan)
		expect(await setupPlanDigest({ ...plan, env: { B: "2", A: "1" } })).toBe(digest)
		expect(await setupPlanDigest({ ...plan, env: { A: "1", B: "3" } })).not.toBe(digest)
		expect(await setupPlanDigest({ ...plan, script: "y" })).not.toBe(digest)
		expect(await setupPlanDigest({ ...plan, packages: { pip: ["typescript"] } })).not.toBe(digest)
		expect(await setupPlanDigest({ env: { A: "1" } })).toBe("")
	})

	it("runs again on the same machine when the packages or the script changed", () => {
		const { command, exec, driverOnly } = stubbed()
		const first = exec(driverOnly(command({ packages: { npm: ["typescript"] } }, undefined)))
		const replayed = exec(driverOnly(command({ packages: { npm: ["typescript"] } }, undefined)))
		expect(replayed.calls).toEqual(first.calls)
		const changed = exec(
			driverOnly(command({ packages: { npm: ["typescript", "tsx"] } }, undefined)),
		)
		expect(changed.calls.slice(first.calls.length)).toEqual([
			"npm|install|-g|--no-fund|--no-audit|--|typescript|tsx",
		])
		const scripted = exec(
			driverOnly(
				command({ packages: { npm: ["typescript", "tsx"] }, script: "x" }, 'echo "$0" >> "$LOG"'),
			),
		)
		expect(scripted.calls.length).toBeGreaterThan(changed.calls.length + 1)
		expect(readSetupResult(scripted, 0)).toMatchObject({ ok: true })
	})

	it.each([
		{
			output: "a long ASCII line",
			script: String.raw`printf "%0100000d\n" 0; echo last; exit 2`,
			tail: "0".repeat(1995) + "\nlast",
		},
		{
			output: "an emoji at the tail boundary",
			script: String.raw`printf "🧪%01995dlast\n" 0; exit 2`,
			tail: "0".repeat(1995) + "last",
		},
	])("returns and retains a bounded tail for $output", ({ script, tail }) => {
		const { command, exec, driverOnly } = stubbed()
		const setup = () => exec(driverOnly(command({ script: "x" }, script)))
		const first = setup()
		const replay = setup()
		expect(Buffer.byteLength(first.stdout)).toBeLessThan(8100)
		expect(first.stdout.isWellFormed()).toBe(true)
		expect(replay.stdout).toBe(first.stdout)
		expect(readSetupResult(first, 0)).toEqual({ ok: false, step: "script", tail })
		expect(readSetupResult(first, 0)).toEqual(readSetupResult(replay, 0))
		expect(readFileSync(join(directory, "state", "output")).byteLength).toBeLessThanOrEqual(8000)
	})

	it.each([
		{ value: "one-line-value", kept: "line-value" },
		{ value: "first line\nsecond line\nthird line", kept: "nd line\nthird line" },
		{ value: "schlüssel-wort", kept: "\u00FCssel-wort" },
	])("hides the rest of $value when the machine's cut falls inside it", ({ value, kept }) => {
		const { command, exec, driverOnly } = stubbed()
		// The driver ends the output with an empty line and the line that names the failed step.
		const ending = "\n\ncheckfu-setup-failed script 2\n"
		const cutInCharacter = kept.startsWith("\u00FC") ? 1 : 0
		const filler = 8000 - Buffer.byteLength(kept + ending) + cutInCharacter
		const script = `printf '%s' "$VALUE"; printf "%0${filler}d\\n" 0; exit 2`
		const result = exec(driverOnly(command({ script: "x" }, `VALUE='${value}'\n${script}`)))
		expect(result.stdout).toContain(kept.slice(cutInCharacter))
		expect(readSetupResult(result, 0, 60, 9000, { KEY: value })).toEqual({
			ok: false,
			step: "script",
			tail: "0".repeat(filler),
		})
	})

	it.each([
		{ value: "one-line-value", written: "one-line" },
		{ value: "first line\nsecond line\nthird line", written: "first line\nsecond" },
		{ value: "sch\u00FCssel-wort", written: "sch\u00FC" },
	])(
		"hides the start of $value when setup is stopped while it is written",
		({ value, written }) => {
			const { command, exec, driverOnly } = stubbed()
			const inCharacter = written.endsWith("\u00FC") ? 1 : 0
			const bytes = Buffer.byteLength(written) - inCharacter
			const script = `echo building; printf '%s' "$VALUE" | head -c ${bytes}; sleep 3`
			const argv = driverOnly(command({ script: "x" }, `VALUE='${value}'\n${script}`))
			const { exitCode } = exec(argv, 1500)
			expect(exitCode).toBe(137)
			const output = readFileSync(join(directory, "state", "output"), "utf8")
			expect(output).toContain(written.slice(0, written.length - inCharacter))
			const stdout = `checkfu-setup-step script\n${output}`
			expect(readSetupResult({ exitCode, stdout, stderr: "" }, 2, 2, 9000, { KEY: value })).toEqual(
				{
					ok: false,
					step: "script",
					tail: "Setup stopped at its limit of 2 seconds.\nbuilding",
				},
			)
		},
	)

	it.runIf(hasWrapper)(
		"lets a later run take the lock while the script's background job is still running",
		() => {
			const { command, exec } = stubbed()
			const first = exec(
				command({ script: "x" }, 'sleep 30 >/dev/null 2>&1 & echo $! >> "$DIR/pids"', {
					state: join(directory, "one"),
				}),
			)
			expect(first.exitCode).toBe(0)
			const second = exec(command({ script: "x" }, "true", { state: join(directory, "two") }))
			expect(second.exitCode).toBe(0)
			expect(second.ms).toBeLessThan(10_000)
		},
	)
})
