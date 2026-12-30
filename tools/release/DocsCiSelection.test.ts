import * as Schema from "effect/Schema"
import { execFile, execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { expect, it } from "vitest"

const turbo = fileURLToPath(new URL("../../node_modules/.bin/turbo", import.meta.url))
const config = readFileSync(new URL("../../turbo.json", import.meta.url))
const { packageManager } = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ packageManager: Schema.String })),
)(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
const decodeTasks = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			tasks: Schema.Array(
				Schema.Struct({
					taskId: Schema.String,
					inputs: Schema.Record(Schema.String, Schema.String),
				}),
			),
		}),
	),
)

// The unwatched files come first: their check fails if the later commits count as well.
it.for([
	{
		task: "test:docs",
		files: [
			["apps/app/README.md", false],
			["examples/assistant/src/Assistant.ts", true],
			["README.md", true],
			["apps/docs/concepts/files.mdx", true],
			["apps/docs/guides/agents-as-code.mdx", true],
			["apps/docs/reference/http-api.mdx", true],
			["openapi.json", true],
			["apps/api/src/Http/OpenApiTools.ts", true],
			["apps/api/src/Http/HttpHelpers.ts", true],
			["packages/domain/src/Mcp/McpServers.ts", true],
			["packages/sdk/src/TextBounds.ts", true],
			["tools/release/DocsFileTransfers.test.ts", true],
			["tools/release/DocsHttpReference.test.ts", true],
			["tools/release/example-fixture.ts", true],
		],
	},
	{
		task: "test:package",
		files: [
			["release-notes/a-note.md", false],
			["apps/app/src/App.tsx", false],
			["apps/api/test/Example.test.ts", false],
			["apps/api/test/helpers/Example.ts", true],
			["apps/api/test/workerd/Example.workerd.ts", true],
			["apps/api/src/Example.ts", true],
			["apps/app/src/integration-examples.ts", true],
			["apps/docs/concepts/files.mdx", true],
			["checkfu.deployment.json", true],
			["LICENSE", true],
			["openapi.json", true],
			["packages/sdk/src/TextBounds.ts", true],
			["tools/release/Build.ts", true],
		],
	},
	{
		task: "test",
		files: [
			["README.md", ["@checkfu/api#test", "@checkfu/cli#test"]],
			["apps/docs/concepts/files.mdx", ["@checkfu/release#test"]],
			["apps/api/test/Example.test.ts", ["@checkfu/api#test", "@checkfu/release#test"]],
			["apps/app/src/App.tsx", ["@checkfu/app#test", "@checkfu/release#test"]],
			["packages/ui/src/theme.ts", ["@checkfu/release#test"]],
			["examples/assistant/src/Assistant.ts", ["@checkfu/cli#test", "@checkfu/release#test"]],
			[
				"apps/api/src/Example.ts",
				["@checkfu/api#test", "@checkfu/app#test", "@checkfu/cli#test", "@checkfu/release#test"],
			],
		],
	},
] as const)(
	"selects $task for the files it reads",
	{ timeout: 30_000 },
	async ({ task, files }) => {
		const root = mkdtempSync(join(tmpdir(), "checkfu-docs-ci-"))
		const run = (command: string, ...args: Array<string>) =>
			execFileSync(command, args, { cwd: root, encoding: "utf8" })
		const commit = (message: string) => {
			run("git", "add", "--all")
			run(
				"git",
				"-c",
				"user.email=fixture@checkfu.test",
				"-c",
				"user.name=Fixture",
				"-c",
				"commit.gpgsign=false",
				"-c",
				"core.hooksPath=/dev/null",
				"commit",
				"-qm",
				message,
			)
		}
		const update = (file: string, content: string) => {
			const absolute = join(root, file)
			mkdirSync(dirname(absolute), { recursive: true })
			writeFileSync(absolute, content)
		}
		const apps = ["api", "app", "cli"]
		try {
			update(
				"package.json",
				JSON.stringify({
					name: "checkfu-docs-ci-fixture",
					private: true,
					packageManager,
					workspaces: ["tools/release", "packages/sdk", ...apps.map((name) => `apps/${name}`)],
				}),
			)
			update(
				"tools/release/package.json",
				JSON.stringify({
					name: "@checkfu/release",
					version: "0.0.0",
					scripts: { [task]: "vitest run" },
					dependencies: { "@checkfu/sdk": "workspace:*", "@checkfu/cli": "workspace:*" },
				}),
			)
			update(
				"packages/sdk/package.json",
				JSON.stringify({ name: "@checkfu/sdk", version: "0.0.0" }),
			)
			for (const name of apps) {
				update(
					`apps/${name}/package.json`,
					JSON.stringify({
						name: `@checkfu/${name}`,
						version: "0.0.0",
						scripts: { test: "vitest run" },
						devDependencies: name === "api" ? {} : { "@checkfu/api": "workspace:*" },
					}),
				)
			}
			writeFileSync(join(root, "turbo.json"), config)
			update(".gitignore", "node_modules/\n")
			for (const directory of ["apps/app", "packages/ui", "examples/assistant"]) {
				update(`${directory}/node_modules/installed/index.js`, "export {}")
			}
			run("bun", "install", "--ignore-scripts")
			run("git", "init", "-q")
			commit("Create fixture")
			for (const [file] of files) {
				update(file, "Changed configuration.\n")
				commit(file)
			}
			const commits = run("git", "rev-list", "--reverse", "HEAD").trim().split("\n")
			const selections = await Promise.all(
				files.map(async ([file], index) => {
					const { stdout } = await promisify(execFile)(
						turbo,
						[
							"run",
							task,
							"--affected",
							...(task === "test" ? [] : ["--filter=@checkfu/release"]),
							"--dry=json",
						],
						{
							cwd: root,
							env: {
								...process.env,
								TURBO_SCM_BASE: commits[index],
								TURBO_SCM_HEAD: commits[index + 1],
							},
						},
					)
					const selected = decodeTasks(stdout).tasks.map(({ taskId, inputs }) => {
						expect(Object.keys(inputs).filter((path) => path.includes("/node_modules/"))).toEqual(
							[],
						)
						return taskId
					})
					return [file, selected.filter((taskId) => !taskId.endsWith("#transit")).toSorted()]
				}),
			)
			expect(selections).toEqual(
				files.map(([file, selected]) => [
					file,
					typeof selected === "boolean" ? (selected ? [`@checkfu/release#${task}`] : []) : selected,
				]),
			)
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	},
)
