import {
	MAX_SETUP_STEPS,
	MAX_ENVIRONMENT_VARIABLES,
	AptPackage,
	NpmPackage,
	PipPackage,
} from "@checkfu/sdk/Schemas"
import type {
	EnvironmentConfigInput,
	EnvironmentFile,
	EnvironmentSetupStep,
} from "@checkfu/sdk/Schemas"
import { AGENT_PACKAGE_ENV } from "./MachineSetup.ts"

/** A Dockerfile line the importer could not turn into environment config. */
interface UnmappedLine {
	readonly line: number
	readonly instruction: string
	readonly reason: string
}

export interface DockerfileImport {
	readonly config: EnvironmentConfigInput
	readonly base_image: string | null
	readonly unmapped: ReadonlyArray<UnmappedLine>
}

interface Instruction {
	readonly line: number
	readonly keyword: string
	readonly rest: string
}

const instructionsOf = (dockerfile: string): ReadonlyArray<Instruction> => {
	const instructions: Array<Instruction> = []
	let start = 0
	let pending: Array<string> = []
	dockerfile.split(/\r?\n/u).forEach((raw, index) => {
		const trimmed = raw.trim()
		if (pending.length === 0) {
			if (trimmed === "" || trimmed.startsWith("#")) {
				return
			}
			start = index + 1
		} else if (trimmed.startsWith("#")) {
			return
		}
		const continued = trimmed.endsWith("\\")
		pending.push(continued ? trimmed.slice(0, -1) : trimmed)
		if (!continued) {
			const text = pending.join(" ").trim()
			const space = text.search(/\s/u)
			instructions.push({
				line: start,
				keyword: (space === -1 ? text : text.slice(0, space)).toUpperCase(),
				rest: space === -1 ? "" : text.slice(space).trim(),
			})
			pending = []
		}
	})
	if (pending.length > 0) {
		const text = pending.join(" ").trim()
		const space = text.search(/\s/u)
		instructions.push({
			line: start,
			keyword: (space === -1 ? text : text.slice(0, space)).toUpperCase(),
			rest: space === -1 ? "" : text.slice(space).trim(),
		})
	}
	return instructions
}

type ValueOf = (name: string) => string | undefined

/**
 * Splits shell-like words, honouring single and double quotes; null when quoting is unbalanced.
 * With `valueOf`, a variable outside single quotes becomes its value, and one without a value, or
 * with a modifier such as `${NAME:-other}`, makes the whole text null.
 */
const wordsOf = (text: string, valueOf?: ValueOf): ReadonlyArray<string> | null => {
	const words: Array<string> = []
	let word = ""
	let inWord = false
	let quote: "'" | '"' | null = null
	for (let index = 0; index < text.length; index += 1) {
		const char = text.charAt(index)
		const reference =
			valueOf !== undefined && char === "$" && quote !== "'"
				? /^\$(?:\{(\w+)\}|([A-Za-z_]\w*)|\{)/u.exec(text.slice(index))
				: null
		if (reference !== null) {
			const value = valueOf?.(reference[1] ?? reference[2] ?? "")
			if (value === undefined) {
				return null
			}
			word += value
			inWord = true
			index += reference[0].length - 1
		} else if (quote === null && char === "\\" && index + 1 < text.length) {
			index += 1
			word += text.charAt(index)
			inWord = true
		} else if (quote !== null) {
			if (char === quote) {
				quote = null
			} else if (char === "\\" && quote === '"' && index + 1 < text.length) {
				index += 1
				word += text.charAt(index)
			} else {
				word += char
			}
		} else if (char === "'" || char === '"') {
			quote = char
			inWord = true
		} else if (/\s/u.test(char)) {
			if (inWord) {
				words.push(word)
				word = ""
				inWord = false
			}
		} else {
			word += char
			inWord = true
		}
	}
	if (quote !== null) {
		return null
	}
	if (inWord) {
		words.push(word)
	}
	return words
}

const execFormOf = (rest: string): ReadonlyArray<string> | null => {
	if (!rest.startsWith("[")) {
		return null
	}
	try {
		const parsed: unknown = JSON.parse(rest)
		return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : null
	} catch {
		return null
	}
}

const quoted = (word: string) =>
	/^[A-Za-z0-9_./:=@%+-]+$/u.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`

const envPairsOf = (
	rest: string,
	valueOf: ValueOf,
): ReadonlyArray<readonly [string, string]> | null => {
	const words = wordsOf(rest, valueOf)
	if (words === null || words.length === 0) {
		return null
	}
	if (!words[0]?.includes("=")) {
		const [name, ...value] = words
		return name === undefined || value.length === 0 ? null : [[name, value.join(" ")]]
	}
	const pairs: Array<readonly [string, string]> = []
	for (const word of words) {
		const equals = word.indexOf("=")
		if (equals <= 0) {
			return null
		}
		pairs.push([word.slice(0, equals), word.slice(equals + 1)])
	}
	return pairs
}

type Manager = "apt" | "npm" | "pip"

interface PackageCommand {
	readonly manager: Manager
	readonly packages: ReadonlyArray<string>
}

const APT_HOUSEKEEPING = [
	/^apt-get update(?: -[a-z]+)*$/u,
	/^apt-get clean$/u,
	/^rm -rf \/var\/lib\/apt\/lists\/\*?$/u,
]

const PACKAGE_PATTERN: Record<Manager, RegExp> = {
	apt: AptPackage,
	npm: NpmPackage,
	pip: PipPackage,
}

/**
 * The options each manager's install may carry and still map to packages: none of them takes a value, so every other
 * word is a package. An install with any other option, such as pip's -r requirements.txt, stays a setup step.
 */
const VALUELESS_OPTIONS: Record<Manager, ReadonlySet<string>> = {
	apt: new Set([
		"-y",
		"--yes",
		"--assume-yes",
		"-q",
		"-qq",
		"-qy",
		"-yq",
		"--quiet",
		"--no-install-recommends",
		"--no-install-suggests",
		"--fix-missing",
	]),
	npm: new Set(["-g", "--global", "--no-fund", "--no-audit", "--silent", "-s", "--unsafe-perm"]),
	pip: new Set([
		"--no-cache-dir",
		"-U",
		"--upgrade",
		"-q",
		"--quiet",
		"--user",
		"--no-deps",
		"--pre",
		"--break-system-packages",
		"--disable-pip-version-check",
		"--no-warn-script-location",
		"--root-user-action=ignore",
	]),
}

const packagesAfter = (manager: Manager, words: ReadonlyArray<string>): PackageCommand | null => {
	const options = words.filter((word) => word.startsWith("-"))
	const packages = words.filter((word) => !word.startsWith("-"))
	return options.every((option) => VALUELESS_OPTIONS[manager].has(option)) &&
		packages.length > 0 &&
		packages.every((name) => PACKAGE_PATTERN[manager].test(name))
		? { manager, packages }
		: null
}

/** One `&&` part of a RUN as package installs, `"housekeeping"` for apt's own upkeep, or null. */
const packageCommandOf = (part: string): PackageCommand | "housekeeping" | null => {
	const normalized = part
		.trim()
		.replaceAll(/\s+/gu, " ")
		.replace(/^DEBIAN_FRONTEND=\S+ /u, "")
	if (APT_HOUSEKEEPING.some((pattern) => pattern.test(normalized))) {
		return "housekeeping"
	}
	const words = wordsOf(normalized)
	if (words === null) {
		return null
	}
	const [first, second, ...rest] = words
	if ((first === "apt-get" || first === "apt") && second === "install") {
		return packagesAfter("apt", rest)
	}
	if ((first === "pip" || first === "pip3") && second === "install") {
		return packagesAfter("pip", rest)
	}
	if (
		(first === "python" || first === "python3") &&
		second === "-m" &&
		rest[0] === "pip" &&
		rest[1] === "install"
	) {
		return packagesAfter("pip", rest.slice(2))
	}
	if (
		first === "npm" &&
		(second === "install" || second === "i") &&
		rest.some((word) => word === "-g" || word === "--global")
	) {
		return packagesAfter("npm", rest)
	}
	return null
}

/** A RUN made only of package installs and apt upkeep, as those installs; otherwise null. */
const packageRunOf = (command: string): ReadonlyArray<PackageCommand> | null => {
	if (/[;|`$<>]|\|\||\n/u.test(command)) {
		return null
	}
	const installs: Array<PackageCommand> = []
	for (const part of command.split("&&")) {
		const mapped = packageCommandOf(part)
		if (mapped === null) {
			return null
		}
		if (mapped !== "housekeeping") {
			installs.push(mapped)
		}
	}
	return installs.length > 0 ? installs : null
}

/** Whether a command runs apt, which only root can. */
const usesApt = (command: string) =>
	/(?:^|[;&|(]\s*|\b(?:sudo|then|do)\s+|=\S*\s+)apt(?:-get)?\s/u.test(command)

const AGENT_DIRECTORIES = ["/home/agent", "/workspace", "/tmp"]
const agentCanMake = (path: string) =>
	path === "/" ||
	AGENT_DIRECTORIES.some((directory) => path === directory || path.startsWith(`${directory}/`))
const notMade = (path: string) =>
	`Setup runs as the agent, which cannot make ${path}. Use a path under ${AGENT_DIRECTORIES.join(", ")}.`

const joinPath = (base: string, path: string) => {
	const joined = path.startsWith("/") ? path : `${base.replace(/\/+$/u, "")}/${path}`
	const parts: Array<string> = []
	for (const part of joined.split("/")) {
		if (part === "" || part === ".") {
			continue
		}
		if (part === "..") {
			parts.pop()
		} else {
			parts.push(part)
		}
	}
	return `/${parts.join("/")}`
}

const IGNORED = new Map([
	["CMD", "A session's machine runs the agent's commands, not an image command."],
	["ENTRYPOINT", "A session's machine runs the agent's commands, not an image entrypoint."],
	["EXPOSE", "A session's machine does not publish ports; previews reach its ports directly."],
	["LABEL", "An environment has no image labels; use its metadata."],
	["USER", "System packages install as root; setup steps and commands run as the agent."],
	["VOLUME", "The session's workspace is saved for it; volumes do not apply."],
	["HEALTHCHECK", "A session's machine has no health check."],
	["ARG", "Build arguments do not apply; use ENV for a variable."],
	["ADD", "ADD can fetch URLs and unpack archives; use COPY of a file, or a setup step."],
	["SHELL", "Setup steps run with bash."],
	["STOPSIGNAL", "A session's machine has no stop signal."],
	["ONBUILD", "An environment is not a base image."],
])

/**
 * Turns a Dockerfile into environment config: its base image is reported and not pulled,
 * package installs become packages, ENV becomes env, COPY of a given file becomes files,
 * WORKDIR sets the directory of the steps after it, and every other RUN becomes one step.
 * A line that only root could run is reported, because steps run as the agent.
 */
export const importDockerfile = (
	dockerfile: string,
	contextFiles: Readonly<Record<string, string>> = {},
): DockerfileImport => {
	const unmapped: Array<UnmappedLine> = []
	const packages: Record<Manager, Array<string>> = { apt: [], npm: [], pip: [] }
	const env: Record<string, string> = {}
	const files: Array<EnvironmentFile> = []
	const steps: Array<EnvironmentSetupStep> = []
	let baseImage: string | null = null
	let laterStage = false
	let workdir = "/"
	const made = new Set(["/"])
	const valueOf: ValueOf = (name) =>
		Object.hasOwn(env, name) ? env[name] : name === "PATH" ? AGENT_PACKAGE_ENV.PATH : undefined
	const skip = (instruction: Instruction, reason: string) =>
		unmapped.push({ line: instruction.line, instruction: instruction.keyword, reason })
	const step = (command: string) => {
		if (!made.has(workdir)) {
			made.add(workdir)
			steps.push({ command: `mkdir -p ${quoted(workdir)}` })
		}
		// Only valid-sized configs need snapshots. The schema rejects larger imports.
		const capture =
			steps.length < MAX_SETUP_STEPS && Object.keys(env).length <= MAX_ENVIRONMENT_VARIABLES
		steps.push({
			command,
			...(workdir === "/" ? {} : { cwd: workdir }),
			...(capture ? { env: { ...env } } : {}),
		})
	}

	for (const instruction of instructionsOf(dockerfile)) {
		const { keyword, rest } = instruction
		laterStage ||= keyword === "FROM" && baseImage !== null
		if (laterStage) {
			skip(instruction, "Only the first stage is imported, and a later FROM starts another one.")
			continue
		}
		if (keyword === "FROM") {
			baseImage = wordsOf(rest)?.find((word) => !word.startsWith("--")) ?? rest
			continue
		}
		if (keyword === "ENV") {
			const pairs = envPairsOf(rest, valueOf)
			if (pairs === null) {
				skip(
					instruction,
					"The variables could not be read, or use one that no ENV before them sets.",
				)
				continue
			}
			const assignments = new Map(pairs)
			const changed = [...assignments].filter(([name, value]) => env[name] !== value)
			if (changed.length > 0 && (packages.npm.length > 0 || packages.pip.length > 0)) {
				skip(
					instruction,
					"A package install cannot use a separate environment. Move ENV before the install or use a setup step.",
				)
				continue
			}
			if (steps.length > 0 && changed.some(([name]) => !Object.hasOwn(env, name))) {
				skip(
					instruction,
					"A new variable here would also affect earlier RUN commands. Define it before the first RUN or set it on individual steps.",
				)
				continue
			}
			for (const [name, value] of assignments) {
				env[name] = value
			}
			continue
		}
		if (keyword === "WORKDIR") {
			const words = wordsOf(rest, valueOf)
			if (words?.length !== 1 || words[0] === undefined) {
				skip(instruction, "WORKDIR takes one directory, with variables that an ENV before it sets.")
				continue
			}
			const directory = joinPath(workdir, words[0])
			if (!agentCanMake(directory)) {
				skip(instruction, `${notMade(directory)} The steps after it run in ${workdir}.`)
				continue
			}
			workdir = directory
			continue
		}
		if (keyword === "RUN") {
			const exec = execFormOf(rest)
			if (exec !== null) {
				step(exec.map(quoted).join(" "))
				continue
			}
			if (rest.startsWith("--")) {
				skip(instruction, "RUN options such as --mount do not apply to setup steps.")
				continue
			}
			// Packages install before every step, so one after a step stays a step to keep its order.
			// No step can change what apt installs, so its packages keep their meaning when moved.
			const mapped = packageRunOf(rest)
			const installs =
				steps.length === 0 || mapped?.every(({ manager }) => manager === "apt") === true
					? mapped
					: null
			if (installs === null) {
				if (usesApt(rest)) {
					skip(
						instruction,
						"Setup steps run as the agent, and apt needs root. Put the system packages in a RUN of their own, with options that take no value.",
					)
				} else {
					step(rest)
				}
				continue
			}
			for (const install of installs) {
				packages[install.manager].push(...install.packages)
			}
			continue
		}
		if (keyword === "COPY") {
			const words = wordsOf(rest, valueOf)
			const options = words?.filter((word) => word.startsWith("--")) ?? []
			const paths = words?.filter((word) => !word.startsWith("--")) ?? []
			const [source, destination] = paths
			if (
				options.some(
					(option) => !option.startsWith("--chmod=") && !option.startsWith("--chown="),
				) ||
				paths.length !== 2 ||
				source === undefined ||
				destination === undefined
			) {
				skip(instruction, "Only COPY of one file from the build context maps to a file.")
				continue
			}
			const content = contextFiles[source.replace(/^\.\//u, "")]
			if (content === undefined) {
				skip(instruction, `${source} was not given in context_files.`)
				continue
			}
			const place = joinPath(workdir, destination)
			const target =
				/(?:^|\/)\.{0,2}$/u.test(destination) || place === workdir
					? joinPath(place, source.split("/").at(-1) ?? source)
					: place
			if (!agentCanMake(target)) {
				skip(instruction, notMade(target))
				continue
			}
			const mode = options.find((option) => option.startsWith("--chmod="))?.slice(8)
			const executable = mode !== undefined && /^[0-7]*[1357][0-7]*$/u.test(mode.slice(-3))
			files.push(executable ? { path: target, content, executable } : { path: target, content })
			continue
		}
		skip(
			instruction,
			IGNORED.get(keyword) ?? `${keyword} is not a Dockerfile instruction this imports.`,
		)
	}

	const commands = steps.map(({ env: atRun, ...step }) => {
		const overrides = Object.entries(atRun ?? {}).filter(([name, value]) => env[name] !== value)
		return overrides.length === 0 ? step : { ...step, env: Object.fromEntries(overrides) }
	})
	const kept = (["apt", "npm", "pip"] as const).filter((manager) => packages[manager].length > 0)
	return {
		config: {
			type: "cloud",
			...(kept.length === 0
				? {}
				: {
						packages: Object.fromEntries(
							kept.map((manager) => [manager, [...new Set(packages[manager])]]),
						),
					}),
			...(Object.keys(env).length === 0 ? {} : { env }),
			...(files.length === 0 ? {} : { files }),
			...(commands.length === 0 ? {} : { setup: { steps: commands } }),
		},
		base_image: baseImage,
		unmapped,
	}
}
