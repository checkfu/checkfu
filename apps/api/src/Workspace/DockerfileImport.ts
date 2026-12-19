import { AptPackage, NpmPackage, PipPackage } from "@checkfu/sdk/Schemas"
import type {
	EnvironmentConfigInput,
	EnvironmentFile,
	EnvironmentSetupStep,
} from "@checkfu/sdk/Schemas"

/** A Dockerfile line the importer could not turn into environment config. */
export interface UnmappedLine {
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

/** Splits shell-like words, honouring single and double quotes; null when quoting is unbalanced. */
const wordsOf = (text: string): ReadonlyArray<string> | null => {
	const words: Array<string> = []
	let word = ""
	let inWord = false
	let quote: "'" | '"' | null = null
	for (let index = 0; index < text.length; index += 1) {
		const char = text.charAt(index)
		if (quote !== null) {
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

const envPairsOf = (rest: string): ReadonlyArray<readonly [string, string]> | null => {
	const words = wordsOf(rest)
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
	["USER", "Setup runs as root and the agent as its own user."],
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
	let workdir = "/"
	const made = new Set(["/"])
	const skip = (instruction: Instruction, reason: string) =>
		unmapped.push({ line: instruction.line, instruction: instruction.keyword, reason })
	const step = (command: string) => {
		if (!made.has(workdir)) {
			made.add(workdir)
			steps.push({ command: `mkdir -p ${quoted(workdir)}` })
		}
		steps.push(workdir === "/" ? { command } : { command, cwd: workdir })
	}

	for (const instruction of instructionsOf(dockerfile)) {
		const { keyword, rest } = instruction
		if (keyword === "FROM") {
			if (baseImage !== null) {
				skip(instruction, "Only the first stage is imported; a later FROM starts another image.")
				continue
			}
			baseImage = wordsOf(rest)?.find((word) => !word.startsWith("--")) ?? rest
			continue
		}
		if (keyword === "ENV") {
			const pairs = envPairsOf(rest)
			if (pairs === null) {
				skip(instruction, "The variables could not be read.")
				continue
			}
			for (const [name, value] of pairs) {
				env[name] = value
			}
			continue
		}
		if (keyword === "WORKDIR") {
			const words = wordsOf(rest)
			if (words?.length !== 1 || words[0] === undefined) {
				skip(instruction, "WORKDIR takes one directory.")
				continue
			}
			workdir = joinPath(workdir, words[0])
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
			const installs = steps.length === 0 ? packageRunOf(rest) : null
			if (installs === null) {
				step(rest)
				continue
			}
			for (const install of installs) {
				packages[install.manager].push(...install.packages)
			}
			continue
		}
		if (keyword === "COPY") {
			const words = wordsOf(rest)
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
			const target = destination.endsWith("/")
				? joinPath(workdir, `${destination}${source.split("/").at(-1) ?? source}`)
				: joinPath(workdir, destination)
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
			...(steps.length === 0 ? {} : { setup: { steps } }),
		},
		base_image: baseImage,
		unmapped,
	}
}
