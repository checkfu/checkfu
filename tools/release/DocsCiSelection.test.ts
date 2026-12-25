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
		Schema.Struct({ tasks: Schema.Array(Schema.Struct({ taskId: Schema.String })) }),
	),
)

it("selects the executable documentation task for guides and their fixtures", async () => {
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
	try {
		// The unwatched file comes first: its check fails if the later commits count as well.
		const files = [
			["apps/app/README.md", false],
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
		] as const
		update(
			"package.json",
			JSON.stringify({
				name: "checkfu-docs-ci-fixture",
				private: true,
				packageManager,
				workspaces: ["tools/release"],
			}),
		)
		update(
			"tools/release/package.json",
			JSON.stringify({
				name: "@checkfu/release",
				version: "0.0.0",
				scripts: { "test:docs": "vitest run Docs" },
			}),
		)
		writeFileSync(join(root, "turbo.json"), config)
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
					["run", "test:docs", "--affected", "--filter=@checkfu/release", "--dry=json"],
					{
						cwd: root,
						env: {
							...process.env,
							TURBO_SCM_BASE: commits[index],
							TURBO_SCM_HEAD: commits[index + 1],
						},
					},
				)
				return [file, decodeTasks(stdout).tasks.map(({ taskId }) => taskId)]
			}),
		)
		expect(selections).toEqual(
			files.map(([file, selected]) => [file, selected ? ["@checkfu/release#test:docs"] : []]),
		)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}, 30_000)
