import { execFile, execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { devNull } from "node:os"
import { basename, join, relative, sep } from "node:path"
import { promisify } from "node:util"

const run = promisify(execFile)

const localGitVariables = execFileSync("git", ["rev-parse", "--local-env-vars"], {
	encoding: "utf8",
	timeout: 15_000,
})
	.trim()
	.split("\n")

const releaseGitEnvironment = () => {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_ATTR_NOSYSTEM: "1" }
	for (const name of localGitVariables) {
		delete env[name]
	}
	return env
}

export const releaseGit = (cwd: string, ...arguments_: ReadonlyArray<string>) =>
	execFileSync("git", ["--no-replace-objects", ...arguments_], {
		cwd,
		encoding: "utf8",
		timeout: 15_000,
		env: releaseGitEnvironment(),
	})

export const archiveReleaseSource = async (source: string, commit: string, prefix: string) => {
	const info = join(source, ".git", "info")
	await mkdir(info, { recursive: true })
	// Retain the paths and blob contents seen by the package build.
	await writeFile(join(info, "attributes"), "* -export-ignore -export-subst\n", {
		flag: "wx",
	})
	const { stdout } = await run(
		"git",
		[
			"--no-replace-objects",
			"-c",
			`core.attributesFile=${devNull}`,
			"archive",
			"--format=tar.gz",
			`--prefix=${prefix}`,
			commit,
		],
		{
			cwd: source,
			encoding: "buffer",
			maxBuffer: 150 * 1024 * 1024,
			timeout: 60_000,
			env: { ...releaseGitEnvironment(), GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
		},
	)
	return stdout
}

const paths = (text: string) => text.split("\0").filter(Boolean)
const relativePath = (root: string, file: string) => relative(root, file).split(sep).join("/")

const sdkCompilerFiles = (output: string) => output.split(/\r?\n/u).filter(Boolean)

export const ignoredSdkInputs = (cwd: string): ReadonlyArray<string> => {
	const ignored = new Set(
		paths(
			releaseGit(
				cwd,
				"ls-files",
				"--others",
				"--ignored",
				"--exclude-standard",
				"-z",
				"--",
				"packages/sdk/src",
			),
		),
	)
	if (ignored.size === 0) {
		return []
	}
	const root = realpathSync(cwd)
	const discovered = execFileSync(
		"bun",
		[
			"x",
			"--no-install",
			"effect-tsgo",
			"tsc",
			"--listFilesOnly",
			"-p",
			"packages/sdk/tsconfig.build.json",
		],
		{ cwd, encoding: "utf8", timeout: 60_000 },
	)
	const sourceFiles = sdkCompilerFiles(discovered)
		.map((file) => relativePath(root, file))
		.filter((file) => ignored.has(file))
	const configFiles = [...ignored].filter((file) => {
		const name = basename(file)
		return name === "tsconfig.json" || name === "package.json"
	})
	return [...new Set([...sourceFiles, ...configFiles])]
}

export const isDirtyCheckout = (cwd: string): boolean =>
	releaseGit(cwd, "status", "--porcelain", "--untracked-files=normal").length > 0 ||
	paths(releaseGit(cwd, "ls-files", "-v", "-z")).some((entry) => /^[a-zS] /u.test(entry))

export const checkoutReleaseSource = async (root: string, commit: string, scratch: string) => {
	const source = join(scratch, "source")
	const attributes = join(scratch, "attributes")
	const objectFormat = releaseGit(root, "rev-parse", "--show-object-format").trim()
	const objects = releaseGit(
		root,
		"rev-parse",
		"--path-format=absolute",
		"--git-path",
		"objects",
	).trim()
	releaseGit(root, "init", "--quiet", "--template=", `--object-format=${objectFormat}`, source)
	await writeFile(join(source, ".git", "objects", "info", "alternates"), `${objects}\n`)
	await writeFile(attributes, "")
	releaseGit(
		source,
		"-c",
		`core.attributesFile=${attributes}`,
		"-c",
		`core.hooksPath=${join(source, ".git", "hooks")}`,
		"-c",
		"core.autocrlf=false",
		"checkout",
		"--quiet",
		"--detach",
		commit,
	)
	return source
}
