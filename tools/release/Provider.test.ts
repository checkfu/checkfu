import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { it, expect } from "vitest"
import { Checkfu } from "@checkfu/sdk"
import { TEST_API_KEY } from "../../apps/mcp/test/helpers/McpHarness.ts"
import { withTestApi } from "./TestApi.ts"

const run = promisify(execFile)

it.runIf(process.env["CHECKFU_TEST_PROVIDER"] === "1")(
	"plans a repair after an agent changes outside the provider",
	{ timeout: 180_000 },
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "checkfu-plan-"))
		try {
			await run("go", ["build", "-o", join(cwd, "terraform-provider-checkfu"), "."], {
				cwd: join(import.meta.dirname, "../terraform"),
			})
			const config = join(cwd, "dev.tfrc")
			await writeFile(
				config,
				`provider_installation {
 dev_overrides {
 "checkfu/checkfu" = ${JSON.stringify(cwd)}
 }
 direct {}
}`,
			)
			const configure = (metadata?: Record<string, string> | null) =>
				writeFile(
					join(cwd, "main.tf"),
					`terraform {
 required_providers {
  checkfu = { source = "checkfu/checkfu" }
 }
}
resource "checkfu_agent" "reviewer" {
 name = "Reviewer"
 model = "gpt-4o-mini"
 description_json = jsonencode(null)
 ${metadata === undefined ? "" : `metadata_json = jsonencode(${JSON.stringify(metadata)})`}
}
resource "checkfu_environment" "workspace" {
 name = "Workspace"
 config_json = jsonencode({type="cloud",networking={type="limited",allowed_hosts=[]}})
}
resource "checkfu_memory_store" "notes" { name = "Notes" }
resource "checkfu_api_key" "reader" {
 name = "Reader"
 scopes_json = jsonencode(["agents:read"])
}
resource "checkfu_webhook" "events" {
 url = "https://hooks.example.com/test"
 event_types_json = jsonencode(["*"])
}
resource "checkfu_automation" "scheduled" {
 name = "Weekly"
 agent = checkfu_agent.reviewer.id
 environment_id = checkfu_environment.workspace.id
 initial_events_json = jsonencode([{type="user.message",content=[{type="text",text="Review."}]}])
}
output "api_secret" {
 value = checkfu_api_key.reader.secret
 sensitive = true
}
output "agent_id" {value = checkfu_agent.reviewer.id}
`,
				)
			await configure({ a: "keep", b: "remove" })
			await withTestApi(async (url) => {
				const cli = async (...args: Array<string>) =>
					(
						await run("terraform", args, {
							cwd,
							env: {
								PATH: process.env["PATH"],
								HOME: cwd,
								TF_CLI_CONFIG_FILE: config,
								CHECKFU_BASE_URL: url,
								CHECKFU_API_KEY: TEST_API_KEY,
								CHECKPOINT_DISABLE: "1",
							},
						})
					).stdout
				const plan = () => cli("plan", "-input=false", "-no-color")
				await cli("apply", "-auto-approve", "-no-color")
				const secret = await cli("output", "-raw", "api_secret")
				expect(secret.length).toBeGreaterThan(12)
				const id = (await cli("output", "-raw", "agent_id")).trim()
				expect(await plan()).toContain("No changes.")
				const owner = new Checkfu({ baseURL: url, apiKey: TEST_API_KEY })
				await owner.agents.update(id, {
					name: "Dashboard edit",
					version: 1,
					metadata: { external: "remove" },
				})
				expect(await cli("plan", "-no-color", "-target=checkfu_memory_store.notes")).toContain(
					"No changes.",
				)
				const drift = await plan()
				expect(drift.includes(secret)).toBe(false)
				expect(drift).toContain('"Dashboard edit" -> "Reviewer"')
				expect(drift).toContain("1 to change")
				await cli("apply", "-auto-approve", "-no-color")
				expect(await plan()).toContain("No changes.")
				expect((await cli("output", "-raw", "api_secret")) === secret).toBe(true)
				const metadata = async () => (await owner.agents.retrieve(id)).metadata
				expect(await metadata()).toEqual({ a: "keep", b: "remove" })
				for (const desired of [{ a: "keep" }, {}, { managed: "yes" }, undefined, null]) {
					await configure(desired)
					await cli("apply", "-auto-approve", "-no-color")
					expect(await metadata()).toEqual(
						desired === undefined ? { managed: "yes" } : (desired ?? {}),
					)
					expect(await plan()).toContain("No changes.")
				}
				await cli("destroy", "-auto-approve", "-no-color")
			})
		} finally {
			await rm(cwd, { recursive: true, force: true })
		}
	},
)
