import { spawnSync } from "node:child_process"
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { MAX_FILE_BYTES } from "@checkfu/sdk/Limits"
import { AutomationHttpPolling } from "@checkfu/sdk/AutomationPolling"
import { RunGoalConfig } from "@checkfu/sdk/RunGoal"
import { parse } from "@cloudflare/forge"
import type { Json } from "@cloudflare/forge"
import { describe, expect, it } from "@effect/vitest"
import * as HttpApi from "effect/http-api/HttpApi"
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as HttpApiGroup from "effect/http-api/HttpApiGroup"
import * as OpenApi from "effect/http-api/OpenApi"
import * as Schema from "effect/Schema"
import { generateApplySchemas } from "../src/ApplySchemas.ts"
import { generateCliFiles } from "../src/CliTransformer.ts"
import { readBounds } from "../src/JsonShapes.ts"
import { generateDocsTables, sessionFilterTable } from "../src/DocsTables.ts"
import { REPO_ROOT, runGenerate, runGenerateCommand } from "../src/Generate.ts"
import { exportDeterministicOpenApiJson } from "../src/OpenApiExport.ts"
import { generateSdkFiles } from "../src/SdkTransformer.ts"
import { buildSurfaceCatalog } from "../src/SurfaceCatalog.ts"

// Each run generates the whole surface and formats it in a child process; package suites share
// the runner, so a test with several runs needs more than the default five seconds.
const WHOLE_GENERATION = { timeout: 30_000 }

// Building the document takes over a second and checks that two builds are equal, so the tests share one.
const openApiJson = exportDeterministicOpenApiJson()

describe("Cloudflare Forge pipeline", () => {
	it("shows both workspace history and stateless prompts in the generated runs help", () => {
		const help = spawnSync("bun", ["checkfu", "--help"], { cwd: REPO_ROOT, encoding: "utf8" })
		expect(help.status, help.stderr).toBe(0)
		expect(help.stdout).toMatch(/^ +runs +List .*runs.*without keeping a session/mu)
	})

	it("describes no field twice, since readers show only the outer description", () => {
		const isDescribed = Schema.is(
			Schema.Struct({
				description: Schema.String,
				allOf: Schema.Array(Schema.Struct({ description: Schema.optionalKey(Schema.String) })),
			}),
		)
		const twice: Array<string> = []
		const visit = (value: Json, path: string): void => {
			if (typeof value !== "object" || value === null) {
				return
			}
			if (
				isDescribed(value) &&
				value.allOf.some((part) => (part.description ?? value.description) !== value.description)
			) {
				twice.push(path)
			}
			for (const [key, item] of Object.entries<Json>(value)) {
				visit(item, `${path}/${key}`)
			}
		}
		visit(JSON.parse(openApiJson) as Json, "")
		expect(twice).toEqual([])
	})

	it("generates the Automation project mount schema", () => {
		const automation = generateApplySchemas().find(({ relativePath }) =>
			relativePath.endsWith("/automation.json"),
		)
		expect(automation?.content).toContain('"memory_store_id":')
		expect(automation?.content).not.toContain('"authorization_token":')
	})

	it("marks a File's duplicate type and size fields deprecated in the OpenAPI document", () => {
		const files: Array<Record<string, Json>> = []
		JSON.parse(openApiJson, (key, value: Json) => {
			if (
				key === "properties" &&
				value !== null &&
				typeof value === "object" &&
				"mime_type" in value &&
				"content_type" in value
			) {
				files.push(value)
			}
			return value
		})
		const deprecated = (schema: Json | undefined): boolean =>
			JSON.stringify(schema ?? null).includes('"deprecated":true')
		expect(files.length).toBeGreaterThan(0)
		for (const file of files) {
			expect([deprecated(file["mime_type"]), deprecated(file["size_bytes"])]).toEqual([true, true])
			expect([deprecated(file["content_type"]), deprecated(file["size"])]).toEqual([false, false])
		}
	})

	it("exports a deterministic OpenAPI document that Forge resolves cleanly with no beta prefix", () => {
		const forge = parse(openApiJson)

		const resolved = forge.groups.flatMap((group) =>
			group.methods.map((method) => ({
				group: group.path.map((part) => part.kebab()).join(":"),
				name: method.name.kebab(),
				httpMethod: method.httpMethod,
				path: method.path,
			})),
		)

		expect(resolved).toEqual([
			{ group: "activity", name: "list", httpMethod: "GET", path: "/v1/activity" },
			{
				group: "agents",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/agents/{agent_id}/archive",
			},
			{
				group: "agents",
				name: "change-experiment",
				httpMethod: "POST",
				path: "/v1/agents/{agent_id}/experiment",
			},
			{ group: "agents", name: "create", httpMethod: "POST", path: "/v1/agents" },
			{
				group: "agents",
				name: "create-profile",
				httpMethod: "POST",
				path: "/v1/agents/{agent_id}/profiles",
			},
			{
				group: "agents",
				name: "experiment",
				httpMethod: "GET",
				path: "/v1/agents/{agent_id}/experiment",
			},
			{
				group: "agents",
				name: "get-by-key",
				httpMethod: "GET",
				path: "/v1/agents/by-key/{key}",
			},
			{
				group: "agents",
				name: "get-profile",
				httpMethod: "GET",
				path: "/v1/agents/{agent_id}/profiles/{name}",
			},
			{ group: "agents", name: "list", httpMethod: "GET", path: "/v1/agents" },
			{
				group: "agents",
				name: "list-profiles",
				httpMethod: "GET",
				path: "/v1/agents/{agent_id}/profiles",
			},
			{
				group: "agents",
				name: "message",
				httpMethod: "POST",
				path: "/v1/agents/{agent_id}/message",
			},
			{
				group: "agents",
				name: "move-profile",
				httpMethod: "POST",
				path: "/v1/agents/{agent_id}/profiles/{name}",
			},
			{
				group: "agents",
				name: "publish",
				httpMethod: "POST",
				path: "/v1/agents/{agent_id}/publish",
			},
			{
				group: "agents",
				name: "put-by-key",
				httpMethod: "PUT",
				path: "/v1/agents/by-key/{key}",
			},
			{ group: "agents", name: "retrieve", httpMethod: "GET", path: "/v1/agents/{agent_id}" },
			{
				group: "agents",
				name: "rollback",
				httpMethod: "POST",
				path: "/v1/agents/{agent_id}/rollback",
			},
			{
				group: "agents",
				name: "suggest-eval-cases",
				httpMethod: "GET",
				path: "/v1/agents/{agent_id}/eval_suggestions",
			},
			{
				group: "agents",
				name: "suggest-instructions",
				httpMethod: "GET",
				path: "/v1/agents/{agent_id}/instruction_suggestions",
			},
			{
				group: "agents",
				name: "test-instruction-suggestions",
				httpMethod: "POST",
				path: "/v1/agents/{agent_id}/instruction_suggestions/test",
			},
			{ group: "agents", name: "update", httpMethod: "POST", path: "/v1/agents/{agent_id}" },
			{
				group: "agents:versions",
				name: "list",
				httpMethod: "GET",
				path: "/v1/agents/{agent_id}/versions",
			},
			{
				group: "api-keys",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/api_keys/{api_key_id}/archive",
			},
			{ group: "api-keys", name: "create", httpMethod: "POST", path: "/v1/api_keys" },
			{ group: "api-keys", name: "list", httpMethod: "GET", path: "/v1/api_keys" },
			{
				group: "api-keys",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/api_keys/{api_key_id}",
			},
			{ group: "artifacts", name: "create", httpMethod: "POST", path: "/v1/artifacts" },
			{
				group: "artifacts",
				name: "create-link",
				httpMethod: "POST",
				path: "/v1/artifacts/{artifact_id}/links",
			},
			{
				group: "artifacts",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/artifacts/{artifact_id}",
			},
			{
				group: "artifacts",
				name: "delete-if-version",
				httpMethod: "DELETE",
				path: "/v1/artifacts/{artifact_id}/delete_if_version",
			},
			{
				group: "artifacts",
				name: "inspect-skill",
				httpMethod: "GET",
				path: "/v1/artifacts/{artifact_id}/skill",
			},
			{ group: "artifacts", name: "list", httpMethod: "GET", path: "/v1/artifacts" },
			{
				group: "artifacts",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/artifacts/{artifact_id}",
			},
			{
				group: "artifacts:versions",
				name: "create",
				httpMethod: "POST",
				path: "/v1/artifacts/{artifact_id}/versions",
			},
			{
				group: "artifacts:versions",
				name: "file",
				httpMethod: "GET",
				path: "/v1/artifacts/{artifact_id}/versions/{version}/file",
			},
			{
				group: "artifacts:versions",
				name: "list",
				httpMethod: "GET",
				path: "/v1/artifacts/{artifact_id}/versions",
			},
			{
				group: "artifacts:versions",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/artifacts/{artifact_id}/versions/{version}",
			},
			{ group: "audit", name: "export", httpMethod: "GET", path: "/v1/audit/export" },
			{ group: "audit", name: "list", httpMethod: "GET", path: "/v1/audit" },
			{ group: "audit", name: "verify", httpMethod: "GET", path: "/v1/audit/verify" },
			{
				group: "automation-runs",
				name: "batch-items",
				httpMethod: "GET",
				path: "/v1/automation_runs/{automation_run_id}/steps/{node}/batch_items",
			},
			{
				group: "automation-runs",
				name: "cancel",
				httpMethod: "POST",
				path: "/v1/automation_runs/{automation_run_id}/cancel",
			},
			{
				group: "automation-runs",
				name: "delete-delivery",
				httpMethod: "DELETE",
				path: "/v1/automation_runs/{automation_run_id}/delivery",
			},
			{
				group: "automation-runs",
				name: "delivery",
				httpMethod: "GET",
				path: "/v1/automation_runs/{automation_run_id}/delivery",
			},
			{
				group: "automation-runs",
				name: "label-decision",
				httpMethod: "POST",
				path: "/v1/automation_runs/{automation_run_id}/steps/{node}/feedback",
			},
			{
				group: "automation-runs",
				name: "list",
				httpMethod: "GET",
				path: "/v1/automation_runs",
			},
			{
				group: "automation-runs",
				name: "recover",
				httpMethod: "POST",
				path: "/v1/automation_runs/{automation_run_id}/recover",
			},
			{
				group: "automation-runs",
				name: "rerun",
				httpMethod: "POST",
				path: "/v1/automation_runs/{automation_run_id}/rerun",
			},
			{
				group: "automation-runs",
				name: "resolve-approval",
				httpMethod: "POST",
				path: "/v1/automation_runs/{automation_run_id}/approval",
			},
			{
				group: "automation-runs",
				name: "resume",
				httpMethod: "POST",
				path: "/v1/automation_runs/{automation_run_id}/resume",
			},
			{
				group: "automation-runs",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/automation_runs/{automation_run_id}",
			},
			{
				group: "automation-runs",
				name: "signal-token",
				httpMethod: "GET",
				path: "/v1/automation_runs/{automation_run_id}/signal_token",
			},
			{
				group: "automation-runs",
				name: "step-output",
				httpMethod: "GET",
				path: "/v1/automation_runs/{automation_run_id}/steps/{position}/output",
			},
			{
				group: "automations",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/automations/{automation_id}/archive",
			},
			{
				group: "automations",
				name: "calibration",
				httpMethod: "GET",
				path: "/v1/automations/{automation_id}/nodes/{node}/calibration",
			},
			{
				group: "automations",
				name: "clear-decision-labels",
				httpMethod: "DELETE",
				path: "/v1/automations/{automation_id}/nodes/{node}/feedback",
			},
			{ group: "automations", name: "create", httpMethod: "POST", path: "/v1/automations" },
			{
				group: "automations",
				name: "discard-draft",
				httpMethod: "POST",
				path: "/v1/automations/{automation_id}/draft/discard",
			},
			{ group: "automations", name: "list", httpMethod: "GET", path: "/v1/automations" },
			{
				group: "automations",
				name: "pause",
				httpMethod: "POST",
				path: "/v1/automations/{automation_id}/pause",
			},
			{
				group: "automations",
				name: "publish-draft",
				httpMethod: "POST",
				path: "/v1/automations/{automation_id}/draft/publish",
			},
			{
				group: "automations",
				name: "reset-state",
				httpMethod: "DELETE",
				path: "/v1/automations/{automation_id}/state",
			},
			{
				group: "automations",
				name: "restore-draft",
				httpMethod: "POST",
				path: "/v1/automations/{automation_id}/draft/restore",
			},
			{
				group: "automations",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/automations/{automation_id}",
			},
			{
				group: "automations",
				name: "retrieve-draft",
				httpMethod: "GET",
				path: "/v1/automations/{automation_id}/draft",
			},
			{
				group: "automations",
				name: "retrieve-sample",
				httpMethod: "GET",
				path: "/v1/automations/{automation_id}/sample",
			},
			{
				group: "automations",
				name: "retrieve-state",
				httpMethod: "GET",
				path: "/v1/automations/{automation_id}/state",
			},
			{
				group: "automations",
				name: "retrieve-version",
				httpMethod: "GET",
				path: "/v1/automations/{automation_id}/versions/{revision}",
			},
			{
				group: "automations",
				name: "run",
				httpMethod: "POST",
				path: "/v1/automations/{automation_id}/run",
			},
			{
				group: "automations",
				name: "run-with-input",
				httpMethod: "POST",
				path: "/v1/automations/{automation_id}/run_with_input",
			},
			{
				group: "automations",
				name: "save-draft",
				httpMethod: "PUT",
				path: "/v1/automations/{automation_id}/draft",
			},
			{
				group: "automations",
				name: "test",
				httpMethod: "POST",
				path: "/v1/automations/test",
			},
			{
				group: "automations",
				name: "test-tools",
				httpMethod: "POST",
				path: "/v1/automations/test_tools",
			},
			{
				group: "automations",
				name: "unpause",
				httpMethod: "POST",
				path: "/v1/automations/{automation_id}/unpause",
			},
			{
				group: "automations",
				name: "update",
				httpMethod: "POST",
				path: "/v1/automations/{automation_id}",
			},
			{
				group: "automations",
				name: "update-sample",
				httpMethod: "PUT",
				path: "/v1/automations/{automation_id}/sample",
			},
			{
				group: "automations:runs",
				name: "list",
				httpMethod: "GET",
				path: "/v1/automations/{automation_id}/runs",
			},
			{
				group: "automations:runs",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/automations/{automation_id}/runs/{run}",
			},
			{
				group: "budgets",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/budgets/{budget_id}/archive",
			},
			{ group: "budgets", name: "create", httpMethod: "POST", path: "/v1/budgets" },
			{ group: "budgets", name: "list", httpMethod: "GET", path: "/v1/budgets" },
			{
				group: "budgets",
				name: "pause",
				httpMethod: "POST",
				path: "/v1/budgets/{budget_id}/pause",
			},
			{
				group: "budgets",
				name: "resume",
				httpMethod: "POST",
				path: "/v1/budgets/{budget_id}/resume",
			},
			{
				group: "budgets",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/budgets/{budget_id}",
			},
			{
				group: "budgets",
				name: "update",
				httpMethod: "POST",
				path: "/v1/budgets/{budget_id}",
			},
			{ group: "capabilities", name: "retrieve", httpMethod: "GET", path: "/v1/capabilities" },
			{
				group: "catalog-entries",
				name: "list",
				httpMethod: "GET",
				path: "/v1/catalog_entries",
			},
			{
				group: "catalog-entries",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/catalog_entries/{catalog_entry_id}",
			},
			{
				group: "catalog-entries:openapi-document",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/catalog_entries/{catalog_entry_id}/openapi_document",
			},
			{
				group: "coding-tasks",
				name: "delegate-task",
				httpMethod: "POST",
				path: "/v1/coding_tasks",
			},
			{
				group: "coding-tasks",
				name: "task-artifacts",
				httpMethod: "GET",
				path: "/v1/coding_tasks/{session_id}/artifacts",
			},
			{
				group: "coding-tasks",
				name: "task-status",
				httpMethod: "GET",
				path: "/v1/coding_tasks/{session_id}",
			},
			{ group: "custody", name: "rewrap", httpMethod: "POST", path: "/v1/custody/rewrap" },
			{ group: "decisions", name: "create", httpMethod: "POST", path: "/v1/decisions" },
			{
				group: "environments",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/environments/{environment_id}/archive",
			},
			{ group: "environments", name: "create", httpMethod: "POST", path: "/v1/environments" },
			{
				group: "environments",
				name: "create-runner-key",
				httpMethod: "POST",
				path: "/v1/environments/{environment_id}/runner_key",
			},
			{
				group: "environments",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/environments/{environment_id}",
			},
			{
				group: "environments",
				name: "delete-runner-key",
				httpMethod: "DELETE",
				path: "/v1/environments/{environment_id}/runner_key",
			},
			{
				group: "environments",
				name: "import-dockerfile",
				httpMethod: "POST",
				path: "/v1/environments/import-dockerfile",
			},
			{ group: "environments", name: "list", httpMethod: "GET", path: "/v1/environments" },
			{
				group: "environments",
				name: "rebuild",
				httpMethod: "POST",
				path: "/v1/environments/{environment_id}/rebuild",
			},
			{
				group: "environments",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/environments/{environment_id}",
			},
			{
				group: "environments",
				name: "update",
				httpMethod: "POST",
				path: "/v1/environments/{environment_id}",
			},
			{
				group: "eval-runs",
				name: "compare",
				httpMethod: "GET",
				path: "/v1/eval_runs/{eval_run_id}/compare",
			},
			{
				group: "eval-runs",
				name: "create",
				httpMethod: "POST",
				path: "/v1/eval_runs",
			},
			{
				group: "eval-runs",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/eval_runs/{eval_run_id}",
			},
			{
				group: "eval-sets",
				name: "create",
				httpMethod: "POST",
				path: "/v1/eval_sets",
			},
			{
				group: "eval-sets",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/eval_sets/{eval_set_id}",
			},
			{
				group: "eval-sets",
				name: "list",
				httpMethod: "GET",
				path: "/v1/eval_sets",
			},
			{
				group: "eval-sets",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/eval_sets/{eval_set_id}",
			},
			{
				group: "eval-sets",
				name: "update",
				httpMethod: "POST",
				path: "/v1/eval_sets/{eval_set_id}",
			},
			{
				group: "eval-sets:runs",
				name: "list",
				httpMethod: "GET",
				path: "/v1/eval_sets/{eval_set_id}/runs",
			},
			{
				group: "files",
				name: "complete-upload",
				httpMethod: "POST",
				path: "/v1/files/{file_id}/complete",
			},
			{
				group: "files",
				name: "create-link",
				httpMethod: "POST",
				path: "/v1/files/{file_id}/links",
			},
			{ group: "files", name: "create-upload", httpMethod: "POST", path: "/v1/files/uploads" },
			{ group: "files", name: "delete", httpMethod: "DELETE", path: "/v1/files/{file_id}" },
			{ group: "files", name: "list", httpMethod: "GET", path: "/v1/files" },
			{ group: "files", name: "retrieve", httpMethod: "GET", path: "/v1/files/{file_id}" },
			{
				group: "files",
				name: "retrieve-upload",
				httpMethod: "GET",
				path: "/v1/files/{file_id}/upload",
			},
			{ group: "goals", name: "create", httpMethod: "POST", path: "/v1/goals" },
			{ group: "goals", name: "delete", httpMethod: "DELETE", path: "/v1/goals/{goal_id}" },
			{ group: "goals", name: "list", httpMethod: "GET", path: "/v1/goals" },
			{ group: "goals", name: "rate", httpMethod: "GET", path: "/v1/goals/{goal_id}/rate" },
			{
				group: "history-stores",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/history_stores/{history_store_id}",
			},
			{
				group: "history-stores",
				name: "read",
				httpMethod: "POST",
				path: "/v1/history_stores/{history_store_id}/read",
			},
			{
				group: "history-stores",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/history_stores/{history_store_id}",
			},
			{
				group: "history-stores",
				name: "search",
				httpMethod: "POST",
				path: "/v1/history_stores/{history_store_id}/search",
			},
			{
				group: "history-stores",
				name: "set",
				httpMethod: "PUT",
				path: "/v1/history_stores/{history_store_id}",
			},
			{
				group: "inbound-bindings",
				name: "confirm",
				httpMethod: "POST",
				path: "/v1/inbound_bindings/{binding_id}/confirm",
			},
			{
				group: "inbound-bindings",
				name: "create",
				httpMethod: "POST",
				path: "/v1/inbound_bindings",
			},
			{
				group: "inbound-bindings",
				name: "create-mcp-event-subscription",
				httpMethod: "POST",
				path: "/v1/inbound_bindings/mcp_events/subscriptions",
			},
			{
				group: "inbound-bindings",
				name: "discover-mcp-events",
				httpMethod: "POST",
				path: "/v1/inbound_bindings/mcp_events",
			},
			{ group: "inbound-bindings", name: "list", httpMethod: "GET", path: "/v1/inbound_bindings" },
			{
				group: "inbound-bindings",
				name: "list-mcp-event-profiles",
				httpMethod: "GET",
				path: "/v1/inbound_bindings/mcp_events/profiles",
			},
			{
				group: "inbound-bindings",
				name: "list-mcp-event-subscriptions",
				httpMethod: "GET",
				path: "/v1/inbound_bindings/mcp_events/subscriptions",
			},
			{
				group: "inbound-bindings",
				name: "register-subscription",
				httpMethod: "POST",
				path: "/v1/inbound_bindings/{binding_id}/subscription",
			},
			{
				group: "inbound-bindings",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/inbound_bindings/{binding_id}",
			},
			{
				group: "inbound-bindings",
				name: "retrieve-mcp-event-subscription",
				httpMethod: "GET",
				path: "/v1/inbound_bindings/mcp_events/subscriptions/{binding_id}",
			},
			{
				group: "inbound-bindings",
				name: "revoke",
				httpMethod: "DELETE",
				path: "/v1/inbound_bindings/{binding_id}",
			},
			{
				group: "inbound-bindings",
				name: "revoke-mcp-event-subscription",
				httpMethod: "DELETE",
				path: "/v1/inbound_bindings/mcp_events/subscriptions/{binding_id}",
			},
			{
				group: "inbound-bindings",
				name: "set-signing-secret",
				httpMethod: "PUT",
				path: "/v1/inbound_bindings/{binding_id}/signing_secret",
			},
			{
				group: "inbound-bindings",
				name: "setup",
				httpMethod: "GET",
				path: "/v1/inbound_bindings/{binding_id}/setup",
			},
			{
				group: "inbound-bindings",
				name: "update",
				httpMethod: "POST",
				path: "/v1/inbound_bindings/{binding_id}",
			},
			{
				group: "inbound-channels",
				name: "create",
				httpMethod: "POST",
				path: "/v1/inbound_channels",
			},
			{
				group: "inbound-channels",
				name: "list",
				httpMethod: "GET",
				path: "/v1/inbound_channels",
			},
			{
				group: "inbound-channels",
				name: "list-conversations",
				httpMethod: "GET",
				path: "/v1/inbound_channels/{channel_id}/conversations",
			},
			{
				group: "inbound-channels",
				name: "list-events",
				httpMethod: "GET",
				path: "/v1/inbound_channels/{channel_id}/events",
			},
			{
				group: "inbound-channels",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/inbound_channels/{channel_id}",
			},
			{
				group: "inbound-channels",
				name: "revoke",
				httpMethod: "DELETE",
				path: "/v1/inbound_channels/{channel_id}",
			},
			{
				group: "inbound-channels",
				name: "send-message",
				httpMethod: "POST",
				path: "/v1/inbound_channels/{channel_id}/conversations/{conversation_id}/messages",
			},
			{
				group: "inbound-channels",
				name: "test",
				httpMethod: "POST",
				path: "/v1/inbound_channels/{channel_id}/test",
			},
			{
				group: "inbound-channels",
				name: "update",
				httpMethod: "POST",
				path: "/v1/inbound_channels/{channel_id}",
			},
			{
				group: "inbound-channels:identities",
				name: "create",
				httpMethod: "POST",
				path: "/v1/inbound_channels/{channel_id}/identities",
			},
			{
				group: "inbound-channels:identities",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/inbound_channels/{channel_id}/identities/{identity_id}",
			},
			{
				group: "inbound-channels:identities",
				name: "list",
				httpMethod: "GET",
				path: "/v1/inbound_channels/{channel_id}/identities",
			},
			{
				group: "inbound-channels:identities",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/inbound_channels/{channel_id}/identities/{identity_id}",
			},
			{
				group: "inbound-channels:pairing-codes",
				name: "create",
				httpMethod: "POST",
				path: "/v1/inbound_channels/{channel_id}/pairing_codes",
			},
			{
				group: "issues",
				name: "list",
				httpMethod: "GET",
				path: "/v1/issues",
			},
			{
				group: "issues",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/issues/{issue_id}",
			},
			{
				group: "issues",
				name: "update",
				httpMethod: "POST",
				path: "/v1/issues/{issue_id}",
			},
			{
				group: "memory-stores",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/memory_stores/{memory_store_id}/archive",
			},
			{
				group: "memory-stores",
				name: "create",
				httpMethod: "POST",
				path: "/v1/memory_stores",
			},
			{
				group: "memory-stores",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/memory_stores/{memory_store_id}",
			},
			{
				group: "memory-stores",
				name: "list",
				httpMethod: "GET",
				path: "/v1/memory_stores",
			},
			{
				group: "memory-stores",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/memory_stores/{memory_store_id}",
			},
			{
				group: "memory-stores",
				name: "update",
				httpMethod: "POST",
				path: "/v1/memory_stores/{memory_store_id}",
			},
			{
				group: "memory-stores:memories",
				name: "create",
				httpMethod: "POST",
				path: "/v1/memory_stores/{memory_store_id}/memories",
			},
			{
				group: "memory-stores:memories",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/memory_stores/{memory_store_id}/memories/{memory_id}",
			},
			{
				group: "memory-stores:memories",
				name: "list",
				httpMethod: "GET",
				path: "/v1/memory_stores/{memory_store_id}/memories",
			},
			{
				group: "memory-stores:memories",
				name: "redact",
				httpMethod: "POST",
				path: "/v1/memory_stores/{memory_store_id}/memories/{memory_id}/redact",
			},
			{
				group: "memory-stores:memories",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/memory_stores/{memory_store_id}/memories/{memory_id}",
			},
			{
				group: "memory-stores:memories",
				name: "update",
				httpMethod: "POST",
				path: "/v1/memory_stores/{memory_store_id}/memories/{memory_id}",
			},
			{
				group: "memory-stores:memories:versions",
				name: "list",
				httpMethod: "GET",
				path: "/v1/memory_stores/{memory_store_id}/memories/{memory_id}/versions",
			},
			{
				group: "memory-stores:memories:versions",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/memory_stores/{memory_store_id}/memories/{memory_id}/versions/{version_id}",
			},
			{ group: "models", name: "list", httpMethod: "GET", path: "/v1/models" },
			{ group: "models", name: "retrieve", httpMethod: "GET", path: "/v1/models/{model_id}" },
			{ group: "oauth-clients", name: "create", httpMethod: "POST", path: "/v1/oauth_clients" },
			{
				group: "oauth-clients",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/oauth_clients/{oauth_client_id}",
			},
			{ group: "oauth-clients", name: "list", httpMethod: "GET", path: "/v1/oauth_clients" },
			{
				group: "oauth-clients",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/oauth_clients/{oauth_client_id}",
			},
			{
				group: "oauth-clients",
				name: "update",
				httpMethod: "POST",
				path: "/v1/oauth_clients/{oauth_client_id}",
			},
			{ group: "otel-exporters", name: "create", httpMethod: "POST", path: "/v1/otel_exporters" },
			{
				group: "otel-exporters",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/otel_exporters/{exporter_id}",
			},
			{ group: "otel-exporters", name: "list", httpMethod: "GET", path: "/v1/otel_exporters" },
			{
				group: "otel-exporters",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/otel_exporters/{exporter_id}",
			},
			{
				group: "otel-exporters",
				name: "test",
				httpMethod: "POST",
				path: "/v1/otel_exporters/{exporter_id}/test",
			},
			{ group: "people", name: "list", httpMethod: "GET", path: "/v1/people" },
			{
				group: "provider-credentials",
				name: "create",
				httpMethod: "POST",
				path: "/v1/provider_credentials",
			},
			{
				group: "provider-credentials",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/provider_credentials/{credential_id}",
			},
			{
				group: "provider-credentials",
				name: "list",
				httpMethod: "GET",
				path: "/v1/provider_credentials",
			},
			{
				group: "provider-credentials",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/provider_credentials/{credential_id}",
			},
			{
				group: "provider-credentials",
				name: "update",
				httpMethod: "POST",
				path: "/v1/provider_credentials/{credential_id}",
			},
			{ group: "runs", name: "batch", httpMethod: "POST", path: "/v1/runs/batch" },
			{
				group: "runs",
				name: "create",
				httpMethod: "POST",
				path: "/v1/runs",
			},
			{
				group: "runs",
				name: "list",
				httpMethod: "GET",
				path: "/v1/runs",
			},
			{
				group: "sessions",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/archive",
			},
			{
				group: "sessions",
				name: "compact",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/compact",
			},
			{ group: "sessions", name: "create", httpMethod: "POST", path: "/v1/sessions" },
			{
				group: "sessions",
				name: "create-token",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/token",
			},
			{
				group: "sessions",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/sessions/{session_id}",
			},
			{
				group: "sessions",
				name: "fork",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/fork",
			},
			{
				group: "sessions",
				name: "import-history",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/import-history",
			},
			{ group: "sessions", name: "list", httpMethod: "GET", path: "/v1/sessions" },
			{
				group: "sessions",
				name: "list-commands",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/commands",
			},
			{
				group: "sessions",
				name: "replay-turn",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/replay",
			},
			{
				group: "sessions",
				name: "reset-context",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/reset-context",
			},
			{ group: "sessions", name: "retrieve", httpMethod: "GET", path: "/v1/sessions/{session_id}" },
			{
				group: "sessions",
				name: "revoke-tokens",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/token/revoke",
			},
			{
				group: "sessions",
				name: "select-runtime",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/runtime",
			},
			{ group: "sessions", name: "update", httpMethod: "POST", path: "/v1/sessions/{session_id}" },
			{
				group: "sessions:browser",
				name: "create-live-view",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/browser/live_view",
			},
			{
				group: "sessions:events",
				name: "list",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/events",
			},
			{
				group: "sessions:events",
				name: "send",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/events",
			},
			{
				group: "sessions:events",
				name: "stream",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/events/stream",
			},
			{
				group: "sessions:inputs",
				name: "cancel",
				httpMethod: "DELETE",
				path: "/v1/sessions/{session_id}/inputs/{input_id}",
			},
			{
				group: "sessions:inputs",
				name: "list",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/inputs",
			},
			{
				group: "sessions:inputs",
				name: "steer",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/inputs/{input_id}/steer",
			},
			{
				group: "sessions:outputs",
				name: "history",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/outputs/history",
			},
			{
				group: "sessions:outputs",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/outputs",
			},
			{
				group: "sessions:processes",
				name: "list",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/processes",
			},
			{
				group: "sessions:processes",
				name: "output",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/processes/{process_id}/output",
			},
			{
				group: "sessions:processes",
				name: "start",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/processes",
			},
			{
				group: "sessions:processes",
				name: "stop",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/processes/{process_id}/stop",
			},
			{
				group: "sessions:resources",
				name: "add",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/resources",
			},
			{
				group: "sessions:resources",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/sessions/{session_id}/resources/{resource_id}",
			},
			{
				group: "sessions:resources",
				name: "list",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/resources",
			},
			{
				group: "sessions:resources",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/resources/{resource_id}",
			},
			{
				group: "sessions:resources",
				name: "update",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/resources/{resource_id}",
			},
			{
				group: "sessions:runs",
				name: "create",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/runs",
			},
			{
				group: "sessions:runs",
				name: "diff",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/runs/{run_id}/diff",
			},
			{
				group: "sessions:runs",
				name: "list",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/runs",
			},
			{
				group: "sessions:runs",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/runs/{run_id}",
			},
			{
				group: "sessions:turns",
				name: "trace",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/turns/{turn}/trace",
			},
			{
				group: "sessions:usage",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/usage",
			},
			{
				group: "sessions:usage:requests",
				name: "list",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/usage/requests",
			},
			{
				group: "sessions:workspace",
				name: "delete-file",
				httpMethod: "DELETE",
				path: "/v1/sessions/{session_id}/workspace/files",
			},
			{
				group: "sessions:workspace",
				name: "list-commits",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/workspace/commits",
			},
			{
				group: "sessions:workspace",
				name: "list-files",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/workspace/files",
			},
			{
				group: "sessions:workspace",
				name: "move-file",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/workspace/files/move",
			},
			{
				group: "sessions:workspace",
				name: "read-file",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/workspace/files/content",
			},
			{
				group: "sessions:workspace",
				name: "restore",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/workspace/restore",
			},
			{
				group: "sessions:workspace",
				name: "search",
				httpMethod: "GET",
				path: "/v1/sessions/{session_id}/workspace/search",
			},
			{
				group: "sessions:workspace",
				name: "write-file",
				httpMethod: "POST",
				path: "/v1/sessions/{session_id}/workspace/files",
			},
			{ group: "usage", name: "list", httpMethod: "GET", path: "/v1/usage" },
			{ group: "usage", name: "series", httpMethod: "GET", path: "/v1/usage/series" },
			{
				group: "vaults",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/vaults/{vault_id}/archive",
			},
			{
				group: "vaults",
				name: "create",
				httpMethod: "POST",
				path: "/v1/vaults",
			},
			{
				group: "vaults",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/vaults/{vault_id}",
			},
			{
				group: "vaults",
				name: "list",
				httpMethod: "GET",
				path: "/v1/vaults",
			},
			{
				group: "vaults",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/vaults/{vault_id}",
			},
			{
				group: "vaults",
				name: "update",
				httpMethod: "POST",
				path: "/v1/vaults/{vault_id}",
			},
			{
				group: "vaults:catalog-credentials",
				name: "create",
				httpMethod: "POST",
				path: "/v1/vaults/{vault_id}/catalog_credentials",
			},
			{
				group: "vaults:connect-sessions",
				name: "create",
				httpMethod: "POST",
				path: "/v1/vaults/{vault_id}/connect_sessions",
			},
			{
				group: "vaults:credentials",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/vaults/{vault_id}/credentials/{credential_id}/archive",
			},
			{
				group: "vaults:credentials",
				name: "create",
				httpMethod: "POST",
				path: "/v1/vaults/{vault_id}/credentials",
			},
			{
				group: "vaults:credentials",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/vaults/{vault_id}/credentials/{credential_id}",
			},
			{
				group: "vaults:credentials",
				name: "list",
				httpMethod: "GET",
				path: "/v1/vaults/{vault_id}/credentials",
			},
			{
				group: "vaults:credentials",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/vaults/{vault_id}/credentials/{credential_id}",
			},
			{
				group: "vaults:credentials",
				name: "update",
				httpMethod: "POST",
				path: "/v1/vaults/{vault_id}/credentials/{credential_id}",
			},
			{
				group: "vaults:tool-calls",
				name: "create",
				httpMethod: "POST",
				path: "/v1/vaults/{vault_id}/tool_calls",
			},
			{ group: "webhooks", name: "create", httpMethod: "POST", path: "/v1/webhooks" },
			{
				group: "webhooks",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/webhooks/{webhook_id}",
			},
			{ group: "webhooks", name: "list", httpMethod: "GET", path: "/v1/webhooks" },
			{
				group: "webhooks",
				name: "pause",
				httpMethod: "POST",
				path: "/v1/webhooks/{webhook_id}/pause",
			},
			{
				group: "webhooks",
				name: "resume",
				httpMethod: "POST",
				path: "/v1/webhooks/{webhook_id}/resume",
			},
			{
				group: "webhooks",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/webhooks/{webhook_id}",
			},
			{
				group: "webhooks",
				name: "rotate-secret",
				httpMethod: "POST",
				path: "/v1/webhooks/{webhook_id}/rotate_secret",
			},
			{
				group: "webhooks",
				name: "test",
				httpMethod: "POST",
				path: "/v1/webhooks/{webhook_id}/test",
			},
			{
				group: "webhooks",
				name: "update",
				httpMethod: "POST",
				path: "/v1/webhooks/{webhook_id}",
			},
			{
				group: "webhooks:deliveries",
				name: "list",
				httpMethod: "GET",
				path: "/v1/webhooks/{webhook_id}/deliveries",
			},
			{
				group: "webhooks:deliveries",
				name: "redeliver",
				httpMethod: "POST",
				path: "/v1/webhooks/{webhook_id}/deliveries/{delivery_id}/redeliver",
			},
			{
				group: "webhooks:deliveries",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/webhooks/{webhook_id}/deliveries/{delivery_id}",
			},
			{
				group: "workspaces",
				name: "archive",
				httpMethod: "POST",
				path: "/v1/workspaces/{workspace_id}/archive",
			},
			{
				group: "workspaces",
				name: "create",
				httpMethod: "POST",
				path: "/v1/workspaces",
			},
			{
				group: "workspaces",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/workspaces/{workspace_id}",
			},
			{
				group: "workspaces",
				name: "list",
				httpMethod: "GET",
				path: "/v1/workspaces",
			},
			{
				group: "workspaces",
				name: "restore",
				httpMethod: "POST",
				path: "/v1/workspaces/{workspace_id}/restore",
			},
			{
				group: "workspaces",
				name: "retrieve",
				httpMethod: "GET",
				path: "/v1/workspaces/{workspace_id}",
			},
			{
				group: "workspaces",
				name: "update",
				httpMethod: "POST",
				path: "/v1/workspaces/{workspace_id}",
			},
			{
				group: "workspaces:invites",
				name: "create",
				httpMethod: "POST",
				path: "/v1/workspaces/{workspace_id}/invites",
			},
			{
				group: "workspaces:invites",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/workspaces/{workspace_id}/invites/{invite_id}",
			},
			{
				group: "workspaces:invites",
				name: "list",
				httpMethod: "GET",
				path: "/v1/workspaces/{workspace_id}/invites",
			},
			{
				group: "workspaces:members",
				name: "create",
				httpMethod: "POST",
				path: "/v1/workspaces/{workspace_id}/members",
			},
			{
				group: "workspaces:members",
				name: "delete",
				httpMethod: "DELETE",
				path: "/v1/workspaces/{workspace_id}/members/{member_id}",
			},
			{
				group: "workspaces:members",
				name: "list",
				httpMethod: "GET",
				path: "/v1/workspaces/{workspace_id}/members",
			},
			{
				group: "workspaces:members",
				name: "sync",
				httpMethod: "POST",
				path: "/v1/workspaces/{workspace_id}/members/sync",
			},
			{
				group: "workspaces:members",
				name: "update",
				httpMethod: "PATCH",
				path: "/v1/workspaces/{workspace_id}/members/{member_id}",
			},
		])

		for (const item of resolved) {
			expect(item.group).not.toContain("beta")
			expect(item.name).not.toContain("beta")
		}

		const spec = JSON.parse(openApiJson) as {
			paths: Record<string, Record<string, Record<string, Json>>>
		}
		const upload = spec.paths["/v1/files"]?.["post"]
		const uploadParams = upload?.["parameters"] as ReadonlyArray<{ name: string }>
		expect(uploadParams.map((parameter) => parameter.name.toLowerCase()).sort()).toEqual([
			"content-length",
			"content_type",
			"expires_in_seconds",
			"filename",
			"idempotency-key",
		])
		expect(
			uploadParams.find((parameter) => parameter.name.toLowerCase() === "content-length"),
		).toMatchObject({
			in: "header",
			required: false,
			schema: { type: "integer", minimum: 0, maximum: MAX_FILE_BYTES },
		})
		expect(upload?.["x-forge-skip"]).toBe(true)
		expect(upload?.["description"]).toContain("A raw upload requires filename and Content-Length.")
		expect(upload?.["requestBody"]).toMatchObject({
			content: { "application/octet-stream": {}, "multipart/form-data": {} },
		})
		const agentsPost = spec.paths["/v1/agents"]?.["post"]
		expect(agentsPost?.["description"]).toBe(
			"Create a reusable agent configuration with a model and an optional system prompt.",
		)
		const agentProps = (
			(agentsPost?.["requestBody"] as Record<string, Record<string, Record<string, Json>>>)?.[
				"content"
			]?.["application/json"]?.["schema"] as
				| { readonly properties?: Record<string, { readonly description?: string }> }
				| undefined
		)?.properties
		expect(agentProps?.["system"]?.description).toBe("System prompt text")
		expect(agentProps?.["model"]?.description).not.toContain("YAML")
		expect(agentProps?.["model"]?.description).not.toContain("@file")

		const listEventsParams = (spec.paths["/v1/sessions/{session_id}/events"]?.["get"]?.[
			"parameters"
		] ?? []) as ReadonlyArray<{ name: string; schema?: { description?: string } }>
		expect(listEventsParams.map((param) => param.name)).not.toContain("after")
		const pageParam = listEventsParams.find((param) => param.name === "page")
		expect(pageParam?.schema?.description).toContain("next_page")
		const orderParam = listEventsParams.find((param) => param.name === "order")
		expect(orderParam?.schema?.description).toContain("desc")

		const cliCommands = generateCliFiles(forge).find((f) => f.path === "Commands.ts")?.content ?? ""
		expect(cliCommands).toContain('FlagWithDescription("System prompt text (supports @file)")')
		expect(cliCommands).toContain(
			`FlagWithDescription("Environment configuration. Omitted networking uses the default policy. Reading an environment returns env, so keep an API key or other secret in a vault's environment_variable credential instead. (JSON, YAML, or @file)")`,
		)
		expect(cliCommands).toContain("accepts flags and/or JSON/YAML on stdin")
		expect(cliCommands).toContain('FlagInt("current-version")')
		expect(cliCommands).toContain(
			'"flagName":"current-version","wireName":"version","location":"body"',
		)
		expect(cliCommands).toContain('"flagName":"at-version","wireName":"version","location":"query"')
		expect(cliCommands).toContain('"flagName":"at-version","wireName":"version","location":"path"')
		expect(cliCommands).toContain(
			'"flagName":"current-version","wireName":"version","location":"query"',
		)
		expect(cliCommands).not.toContain('FlagInt("version")')
		expect(cliCommands).not.toContain('FlagString("authorization-token")')
		expect(cliCommands).not.toContain('FlagString("auth")')
		const createSessionCommand = cliCommands.slice(
			cliCommands.indexOf("const sessionsCreateCommandSpec"),
			cliCommands.indexOf("const sessionsListCommandSpec"),
		)
		expect(createSessionCommand).not.toContain('"flagName":"resources"')
		expect(createSessionCommand).not.toContain('FlagString("resources")')
		expect(
			cliCommands.match(/"flagName":"resources","wireName":"resources","location":"body"/gu),
		).toHaveLength(3)
		expect(cliCommands.match(/FlagString\("resources"\)/gu)).toHaveLength(3)

		expect(cliCommands).not.toContain('FlagString("token")')
		const token = { format: "password", writeOnly: true, "x-forge-sensitive": true }
		const schemaOf = (path: string) => spec.paths[path]?.["post"]?.["requestBody"]
		expect(schemaOf("/v1/vaults/{vault_id}/credentials")).toMatchObject({
			content: {
				"application/json": {
					schema: {
						properties: {
							auth: {
								anyOf: [
									{ properties: { type: { enum: ["static_secret"] }, token } },
									{ properties: { type: { enum: ["mcp_oauth"] }, access_token: token } },
									{ properties: { type: { enum: ["environment_variable"] }, token } },
									{ properties: { type: { enum: ["api_oauth"] }, access_token: token } },
								],
							},
						},
					},
				},
			},
		})
		expect(schemaOf("/v1/vaults/{vault_id}/catalog_credentials")).toMatchObject({
			content: { "application/json": { schema: { properties: { token } } } },
		})
		expect(schemaOf("/v1/vaults/{vault_id}/credentials/{credential_id}")).toMatchObject({
			content: {
				"application/json": {
					schema: {
						properties: {
							token,
							auth: {
								properties: {
									type: { enum: ["mcp_oauth", "api_oauth"] },
									access_token: token,
									refresh_token: token,
									client_secret: token,
								},
							},
						},
					},
				},
			},
		})
	})

	it("bypasses OpenApi.fromApi caching so nondeterministic OpenAPI generation is detected", () => {
		let invocation = 0
		const unstableApi = HttpApi.make("unstable")
			.add(
				HttpApiGroup.make("items").add(
					HttpApiEndpoint.get("get", "/items", { success: Schema.String }),
				),
			)
			.annotate(OpenApi.Transform, (spec) => ({
				...spec,
				info: { ...spec.info, version: `0.0.${++invocation}` },
			}))

		expect(() => exportDeterministicOpenApiJson(unstableApi)).toThrow(/non-deterministic/)
		expect(invocation).toBe(2)
	})

	it("automatically emits CLI and SDK methods when a new endpoint is added to the OpenAPI spec", () => {
		const spec = JSON.parse(openApiJson) as {
			paths: Record<string, Record<string, Json>>
		}
		spec.paths["/v1/agents"] = {
			...spec.paths["/v1/agents"],
			get: {
				operationId: "agents.list",
				summary: "List agents",
				description: "List all agents",
				"x-forge-group-name": "agents",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "agents", endpoint: "list" },
				parameters: [
					{
						name: "limit",
						in: "query",
						required: false,
						description: "Page size",
						schema: { type: "integer" },
					},
					{
						name: "page",
						in: "query",
						required: false,
						description: "Page cursor",
						schema: { type: "string" },
					},
				],
				responses: {
					"200": {
						description: "Success",
						content: {
							"application/json": {
								schema: {
									type: "object",
									properties: {
										data: { type: "array", items: { type: "string" } },
										next_page: { anyOf: [{ type: "string" }, { type: "null" }] },
									},
									required: ["data", "next_page"],
								},
							},
						},
					},
				},
			},
		}

		const forge = parse(JSON.stringify(spec))
		const cliFiles = generateCliFiles(forge)
		const commandsFile = cliFiles.find((f) => f.path === "Commands.ts")
		expect(commandsFile).toBeDefined()
		expect(commandsFile?.content).toContain('"list"')
		expect(commandsFile?.content).toContain('FlagInt("limit")')
		expect(commandsFile?.content).toContain('apiEndpoint: "list"')

		const sdkFiles = generateSdkFiles(forge)
		const resourcesFile = sdkFiles.find((f) => f.path === "Resources.ts")
		const bindingsFile = sdkFiles.find((f) => f.path === "OperationBindings.ts")
		expect(resourcesFile?.content).toContain('"agents.list"')
		expect(resourcesFile?.content).toContain('EndpointSuccess<"agents", "list">')
		expect(resourcesFile?.content).toContain('EndpointJsonSuccess<"agents", "list">')
		const promiseFile = sdkFiles.find((f) => f.path === "FetchBindings.ts")
		expect(promiseFile?.content).toContain('id: "agents.list"')
		expect(promiseFile?.content).toContain(
			'listOperation<PromiseOperationTypes["agents.list"]["result"]>(',
		)
		const routesFile = sdkFiles.find((f) => f.path === "FetchRoutes.ts")?.content ?? ""
		expect(routesFile).toContain('export const agentsList = "agents.list GET /v1/agents ')
		expect(routesFile).not.toMatch(/^export const \w+ = [[{]/mu)
		expect(bindingsFile?.content).toContain('operationId: "agents.list"')
		expect(bindingsFile?.content).toContain('cliCommand: "agents list"')
	})

	it("refuses a request body field without a description, naming the field", () => {
		const spec = JSON.parse(openApiJson) as {
			paths: Record<string, Record<string, Json>>
		}
		spec.paths["/v1/agents/rename"] = {
			post: {
				operationId: "agents.rename",
				summary: "Rename an agent",
				"x-forge-group-name": "agents",
				"x-forge-method-name": "rename",
				"x-checkfu-endpoint": { group: "agents", endpoint: "rename" },
				requestBody: {
					required: true,
					content: {
						"application/json": {
							schema: {
								type: "object",
								properties: {
									name: { type: "string", description: "New name" },
									nickname: { type: "string" },
								},
								required: ["name"],
							},
						},
					},
				},
				responses: {
					"200": {
						description: "Success",
						content: { "application/json": { schema: { type: "object" } } },
					},
				},
			},
		}

		const forge = parse(JSON.stringify(spec))
		expect(() => generateCliFiles(forge)).toThrow(/^POST \/v1\/agents\/rename nickname$/mu)
		expect(() => generateCliFiles(forge)).not.toThrow(/rename name$/mu)
	})

	it("refuses a CLI command group that says nothing about its commands, naming the group", () => {
		const spec = JSON.parse(openApiJson) as {
			paths: Record<string, Record<string, Json>>
		}
		spec.paths["/v1/gadgets"] = {
			get: {
				operationId: "gadgets.list",
				summary: "List gadgets",
				"x-forge-group-name": "gadgets",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "gadgets", endpoint: "list" },
				responses: {
					"200": {
						description: "Success",
						content: { "application/json": { schema: { type: "object" } } },
					},
				},
			},
		}

		expect(() => generateCliFiles(parse(JSON.stringify(spec)))).toThrow(/Missing:\ngadgets$/u)
		const commands =
			generateCliFiles(parse(openApiJson)).find((file) => file.path === "Commands.ts")?.content ??
			""
		expect(commands).not.toContain('CommandWithDescription("Manage ')
		expect(commands).toContain('CommandWithAlias("get")')
	})

	it("requires a reference decision for every Session query key", () => {
		const names = [
			"page",
			"limit",
			"order",
			"include_archived",
			"agent_id",
			"agent_version",
			"key",
			"title",
			"automation_id",
			"memory_store_id",
			"vault_id",
			"statuses",
			"requires_action",
			"metadata",
			"created_at[gt]",
			"created_at[gte]",
			"created_at[lt]",
			"created_at[lte]",
		]
		expect(() => sessionFilterTable([...names, "extra"])).toThrow("extra")
		for (const name of names) {
			expect(() => sessionFilterTable(names.filter((item) => item !== name))).toThrow(name)
		}
		expect(() => sessionFilterTable(names.toSpliced(-1, 1, "created_at[typo]"))).toThrow(
			"created_at[typo]",
		)
	})

	it("writes the docs reference tables from the surface catalog, with hand-written CLI commands last", () => {
		const [cli, sdk] = generateDocsTables(parse(openApiJson), openApiJson)
		expect(cli?.path).toBe("cli-resource-commands.mdx")
		expect(cli?.content).toContain("| `sessions:usage:requests` | `list` |\n")
		expect(cli?.content).toContain(
			"| `files` | `complete-upload`, `create-link`, `create-upload`, `delete`, `list`, `retrieve`, `retrieve-upload`, `upload`, `download` |\n",
		)
		expect(sdk?.path).toBe("sdk-resources.mdx")
		expect(sdk?.content).toContain(
			"| `sessions` | `browser`, `events`, `inputs`, `outputs`, `processes`, `resources`, `runs`, `turns`, `usage`, `usage.requests`, `workspace` |\n",
		)
		expect(sdk?.content).toContain("| `environments` |  |\n")
	})

	it("makes a required query parameter a required CLI flag and carries a command's input bound", () => {
		const spec = JSON.parse(openApiJson) as {
			paths: Record<string, Record<string, Json>>
		}
		spec.paths["/v1/agents/lookup"] = {
			get: {
				operationId: "agents.lookup",
				summary: "Look up an agent",
				description: "Look up an agent by name",
				"x-forge-group-name": "agents",
				"x-forge-method-name": "lookup",
				"x-checkfu-endpoint": { group: "agents", endpoint: "lookup" },
				"x-checkfu-cli": { maxInputBytes: 12_345 },
				parameters: [
					{
						name: "name",
						in: "query",
						required: true,
						description: "The name to look up.",
						schema: { type: "string" },
					},
					{
						name: "limit",
						in: "query",
						required: true,
						description: "How many to list.",
						schema: { type: "integer" },
					},
					{
						name: "order",
						in: "query",
						required: false,
						description: "Sort order.",
						schema: { type: "string" },
					},
				],
				responses: {
					"200": {
						description: "Success",
						content: { "application/json": { schema: { type: "object" } } },
					},
				},
			},
		}

		const forge = parse(JSON.stringify(spec))
		const commands = generateCliFiles(forge).find((f) => f.path === "Commands.ts")?.content ?? ""
		const start = commands.indexOf("const agentsLookupCommandSpec")
		const lookup = commands.slice(
			start,
			commands.indexOf("\n\nconst ", commands.indexOf("const agentsLookupCommand =")),
		)
		expect(lookup).toContain("maxInputBytes: 12_345,")
		expect(lookup).toContain(
			'"flagName":"name","wireName":"name","location":"query","kind":"string","required":true',
		)
		expect(lookup).toContain(
			'"flagName":"limit","wireName":"limit","location":"query","kind":"int","required":true',
		)
		expect(lookup).toContain(
			'"flagName":"order","wireName":"order","location":"query","kind":"string","required":false',
		)
		expect(lookup.split("FlagOptional")).toHaveLength(2)
		expect(lookup).toMatch(/order: FlagString\("order"\)\.pipe\([^)]*\),\s*FlagOptional,/)

		const agentsCreate = commands.slice(
			commands.indexOf("const agentsCreateCommandSpec"),
			commands.indexOf("const agentsCreateCommand ="),
		)
		expect(agentsCreate).not.toContain("maxInputBytes")
		const fileStart = commands.indexOf("const artifactsVersionsFileCommandSpec")
		const fileCommand = commands.slice(
			fileStart,
			commands.indexOf(
				"\n\nconst ",
				commands.indexOf("const artifactsVersionsFileCommand =", fileStart),
			),
		)
		expect(fileCommand).toContain(
			'"flagName":"file","wireName":"file","location":"query","kind":"string","required":true',
		)
		expect(fileCommand).not.toContain("FlagOptional")
	})

	it("maintains 100% 1:1 operation parity across OpenAPI, SDK bindings, and generated CLI commands", () => {
		interface OpenApiOperationDoc {
			readonly "x-forge-skip"?: boolean
			readonly "x-forge-group-name"?: string
			readonly "x-forge-method-name"?: string
			readonly "x-checkfu-endpoint"?: {
				readonly group?: string
				readonly endpoint?: string
			}
		}
		const openApiDoc = JSON.parse(openApiJson) as {
			readonly paths: Readonly<Record<string, Readonly<Record<string, OpenApiOperationDoc>>>>
		}
		const HTTP_METHODS = new Set([
			"get",
			"post",
			"put",
			"patch",
			"delete",
			"head",
			"options",
			"trace",
		])
		const openApiEndpoints: Array<string> = []
		const openApiOperationIds: Array<string> = []
		for (const [_path, pathItem] of Object.entries(openApiDoc.paths)) {
			for (const [httpMethod, rawOp] of Object.entries(pathItem)) {
				if (
					!HTTP_METHODS.has(httpMethod.toLowerCase()) ||
					typeof rawOp !== "object" ||
					rawOp === null
				) {
					continue
				}
				if (rawOp["x-forge-skip"] === true) {
					continue
				}
				const endpointMeta = rawOp["x-checkfu-endpoint"]
				expect(typeof endpointMeta?.group).toBe("string")
				expect(typeof endpointMeta?.endpoint).toBe("string")
				openApiEndpoints.push(`${String(endpointMeta?.group)}.${String(endpointMeta?.endpoint)}`)

				const groupName = rawOp["x-forge-group-name"]
				const methodName = rawOp["x-forge-method-name"]
				expect(typeof groupName).toBe("string")
				expect(typeof methodName).toBe("string")
				openApiOperationIds.push(`${String(groupName)}.${String(methodName)}`)
			}
		}
		const sortUnique = (values: ReadonlyArray<string>): ReadonlyArray<string> =>
			[...new Set(values)].sort()

		const expectedEndpoints = sortUnique(openApiEndpoints)
		const expectedOperationIds = sortUnique(openApiOperationIds)
		expect(expectedEndpoints.length).toBeGreaterThan(0)
		expect(expectedEndpoints.length).toBe(openApiEndpoints.length)
		expect(expectedOperationIds.length).toBe(openApiOperationIds.length)

		const forge = parse(openApiJson)
		const catalog = buildSurfaceCatalog(forge)
		const cliCommands = generateCliFiles(forge).find((f) => f.path === "Commands.ts")?.content ?? ""
		const sdkFiles = generateSdkFiles(forge)
		const sdkResources = sdkFiles.find((f) => f.path === "Resources.ts")?.content ?? ""
		const sdkBindings = sdkFiles.find((f) => f.path === "OperationBindings.ts")?.content ?? ""
		const sdkPromiseResources = sdkFiles.find((f) => f.path === "FetchBindings.ts")?.content ?? ""

		const safety = (group: string, endpoint: string) =>
			catalog.operations.find((op) => op.apiGroup === group && op.apiEndpoint === endpoint)
				?.retrySafety
		expect(safety("memory_stores", "deleteMemory")).toBe("pre-commit-only")
		expect(safety("memory_stores", "delete")).toBe("idempotent")
		expect(safety("inbound_bindings", "create")).toBe("pre-commit-only")
		expect(safety("inbound_bindings", "set_signing_secret")).toBe("pre-commit-only")

		expect(sortUnique(catalog.operations.map((op) => `${op.apiGroup}.${op.apiEndpoint}`))).toEqual(
			expectedEndpoints,
		)
		expect(sortUnique(catalog.operations.map((op) => op.operationId))).toEqual(expectedOperationIds)

		const bindingOperationIds = Array.from(
			sdkBindings.matchAll(/operationId:\s*"([^"]+)"/g),
			(m) => m[1] ?? "",
		)
		expect(sortUnique(bindingOperationIds)).toEqual(expectedOperationIds)
		expect(bindingOperationIds.length).toBe(expectedOperationIds.length)

		const resourceOperationIds = Array.from(
			sdkResources.matchAll(/readonly\s+"([^"]+)":\s*OperationShape</g),
			(m) => m[1] ?? "",
		)
		expect(sortUnique(resourceOperationIds)).toEqual(expectedOperationIds)
		expect(resourceOperationIds.length).toBe(expectedOperationIds.length)

		const cliEndpoints = Array.from(
			cliCommands.matchAll(/apiGroup:\s*"([^"]+)",\s*\n\s*apiEndpoint:\s*"([^"]+)"/g),
			(m) => `${m[1] ?? ""}.${m[2] ?? ""}`,
		)
		expect(sortUnique(cliEndpoints)).toEqual(expectedEndpoints)
		expect(cliEndpoints.length).toBe(expectedEndpoints.length)

		expect(sdkResources).not.toMatch(/from\s+["']\.{1,2}\/[^"']+\.js["']/)
		expect(cliCommands).not.toMatch(/from\s+["']\.{1,2}\/[^"']+\.js["']/)
		expect(sdkResources).toContain('from "../Runtime.ts"')
		expect(sdkPromiseResources).toContain('from "../PromiseRuntime.ts"')
		expect(sdkPromiseResources).not.toMatch(/from\s+["']effect/)
		const promiseOperationIds = Array.from(
			sdkPromiseResources.matchAll(/\bid:\s*"([^"]+)"/g),
			(m) => m[1] ?? "",
		)
		// The one SSE operation goes through the hand-written stream follower instead of an inline spec.
		expect(sdkPromiseResources).toContain("streamSessionEventsPromise(this.#runtime, sessionId")
		expect(sortUnique([...promiseOperationIds, "sessions.events.stream"])).toEqual(
			expectedOperationIds,
		)
		expect(cliCommands).toContain('from "../GeneratedRuntime.ts"')

		expect(sdkResources).not.toContain("beta")
		expect(sdkBindings).not.toContain("beta")

		for (const op of catalog.operations) {
			expect(cliCommands).toContain(`cliLabel: ${JSON.stringify(op.cliCommand)}`)
			expect(sdkBindings).toContain(`cliCommand: ${JSON.stringify(op.cliCommand)}`)
		}
	})

	it("rejects reserved member names and subgroup/method collisions loudly during surface catalog build", () => {
		const reservedSpec = JSON.parse(openApiJson) as {
			paths: Record<string, Record<string, Json>>
		}
		reservedSpec.paths["/v1/agents/then"] = {
			get: {
				operationId: "agents.then",
				"x-forge-group-name": "agents",
				"x-forge-method-name": "then",
				"x-checkfu-endpoint": { group: "agents", endpoint: "then" },
				responses: {
					"200": {
						description: "Success",
						content: { "application/json": { schema: { type: "object" } } },
					},
				},
			},
		}
		const reservedForge = parse(JSON.stringify(reservedSpec))
		expect(() => buildSurfaceCatalog(reservedForge)).toThrow(/Reserved generated member name/)

		const collisionSpec = JSON.parse(openApiJson) as {
			paths: Record<string, Record<string, Json>>
		}
		collisionSpec.paths["/v1/sessions/events-summary"] = {
			get: {
				operationId: "sessions.events",
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "events",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "events" },
				responses: {
					"200": {
						description: "Success",
						content: { "application/json": { schema: { type: "object" } } },
					},
				},
			},
		}
		const collisionForge = parse(JSON.stringify(collisionSpec))
		expect(() => buildSurfaceCatalog(collisionForge)).toThrow(/Collision between subgroup/)
	})

	it("validates generator arguments before running either mode", WHOLE_GENERATION, () => {
		const repoRoot = mkdtempSync(join(tmpdir(), "checkfu-forge-arguments-"))
		try {
			copyFileSync(join(REPO_ROOT, ".oxfmtrc.json"), join(repoRoot, ".oxfmtrc.json"))
			const guides = join(repoRoot, "apps/docs/guides")
			mkdirSync(guides, { recursive: true })
			copyFileSync(
				join(REPO_ROOT, "apps/docs/guides/incoming-integrations.mdx"),
				join(guides, "incoming-integrations.mdx"),
			)
			symlinkSync(join(REPO_ROOT, "node_modules"), join(repoRoot, "node_modules"), "junction")
			const calls: Array<boolean | undefined> = []
			const generate: typeof runGenerate = (options) => {
				calls.push(options?.check)
				return runGenerate({ repoRoot, check: options?.check ?? false })
			}
			expect(runGenerateCommand([], generate)).toBe(0)
			const stale = join(repoRoot, "apps/cli/src/generated/Stale.ts")
			const sentinel = "these bytes belong to the fixture\n"
			writeFileSync(stale, sentinel)
			for (const args of [
				["--chek"],
				["output"],
				["--check", "--unknown"],
				["--check", "--check"],
			]) {
				expect(runGenerateCommand(args, generate)).toBe(1)
				expect(readFileSync(stale, "utf8")).toBe(sentinel)
			}
			expect(calls).toEqual([false])
			expect(runGenerateCommand(["--check"], generate)).toBe(1)
			expect(readFileSync(stale, "utf8")).toBe(sentinel)
			expect(runGenerateCommand([], generate)).toBe(0)
			expect(existsSync(stale)).toBe(false)
			expect(runGenerateCommand(["--check"], generate)).toBe(0)
			expect(calls).toEqual([false, true, false, true])
		} finally {
			rmSync(repoRoot, { recursive: true, force: true })
		}
	})

	it("checks and removes stale files only within generated directories", WHOLE_GENERATION, () => {
		const repoRoot = mkdtempSync(join(tmpdir(), "checkfu-forge-outputs-"))
		try {
			copyFileSync(join(REPO_ROOT, ".oxfmtrc.json"), join(repoRoot, ".oxfmtrc.json"))
			const readme = join(repoRoot, "README.md")
			writeFileSync(readme, "Handwritten README\n")
			symlinkSync(join(REPO_ROOT, "node_modules"), join(repoRoot, "node_modules"), "junction")
			expect(runGenerate({ repoRoot })).toEqual({ ok: true, drifted: [] })
			const coverage = join(repoRoot, "apps/docs/snippets/generated/catalog-coverage.mdx")
			const generatedCoverage = readFileSync(coverage, "utf8")
			expect(generatedCoverage).toMatch(/^\|\s+Surface\s+\|[\s\S]*\|\s+Ranked definitions\s+\|/)
			writeFileSync(coverage, generatedCoverage.replace("Ranked definitions", "Old coverage"))
			const nested = join(repoRoot, "apps/cli/src/generated/old")
			mkdirSync(nested)
			writeFileSync(join(nested, "Stale.ts"), "unused\n")
			const handwritten = join(repoRoot, "apps/cli/src/Handwritten.ts")
			writeFileSync(handwritten, "handwritten\n")
			symlinkSync(handwritten, join(nested, "Linked.ts"))
			symlinkSync(join(repoRoot, "apps/cli/src"), join(nested, "LinkedDirectory"), "junction")
			expect(runGenerate({ repoRoot, check: true })).toEqual({
				ok: false,
				drifted: [
					join("apps/cli/src/generated/old", "Linked.ts"),
					join("apps/cli/src/generated/old", "LinkedDirectory"),
					join("apps/cli/src/generated/old", "Stale.ts"),
					"apps/docs/snippets/generated/catalog-coverage.mdx",
				],
			})
			expect(existsSync(join(nested, "Stale.ts"))).toBe(true)
			expect(runGenerate({ repoRoot })).toEqual({ ok: true, drifted: [] })
			expect(readFileSync(coverage, "utf8")).toBe(generatedCoverage)
			expect(readFileSync(readme, "utf8")).toBe("Handwritten README\n")
			expect(readdirSync(nested)).toEqual([])
			expect(readFileSync(handwritten, "utf8")).toBe("handwritten\n")
			expect(runGenerate({ repoRoot, check: true })).toEqual({ ok: true, drifted: [] })

			const source = join(repoRoot, "apps/cli/src")
			const outside = join(repoRoot, "other")
			renameSync(source, outside)
			symlinkSync(outside, source, "junction")
			expect(() => runGenerate({ repoRoot })).toThrow("Expected a directory within the checkout")
			expect(readFileSync(join(outside, "Handwritten.ts"), "utf8")).toBe("handwritten\n")
		} finally {
			rmSync(repoRoot, { recursive: true, force: true })
		}
	})

	it("refuses linked output parents and standalone output files before writing", () => {
		const repoRoot = mkdtempSync(join(tmpdir(), "checkfu-forge-output-links-"))
		try {
			const root = join(repoRoot, "checkout")
			const other = join(repoRoot, "other")
			mkdirSync(join(root, "apps/cli"), { recursive: true })
			mkdirSync(other)
			symlinkSync(other, join(root, "apps/cli/src"), "junction")
			expect(() => runGenerate({ repoRoot: root })).toThrow(
				"Expected a directory within the checkout",
			)
			expect(readdirSync(other)).toEqual([])
			rmSync(join(root, "apps/cli/src"))
			const outside = join(other, "save.json")
			writeFileSync(outside, "keep")
			symlinkSync(outside, join(root, "openapi.json"))
			expect(() => runGenerate({ repoRoot: root })).toThrow(
				"Expected a regular generated file at openapi.json",
			)
			expect(readFileSync(outside, "utf8")).toBe("keep")
		} finally {
			rmSync(repoRoot, { recursive: true, force: true })
		}
	})

	it("shows how to write a JSON flag whose objects need a type", () => {
		const openApi = exportDeterministicOpenApiJson()
		const commands =
			generateCliFiles(parse(openApi), readBounds(openApi)).find(
				(file) => file.path === "Commands.ts",
			)?.content ?? ""
		const helpOf = (command: string, flag: string): string => {
			const spec = commands.slice(commands.indexOf(`cliLabel: "${command}"`))
			const declared = spec.slice(spec.indexOf(`: FlagString("${flag}").pipe(`))
			const [, help = '""'] = /FlagWithDescription\(\s*("(?:[^"\\]|\\.)*")/u.exec(declared) ?? []
			return String(JSON.parse(help))
		}
		const shapesIn = (help: string) =>
			(help.split("Shape, with the required fields: ")[1] ?? "").split(" or ")

		const matchers = shapesIn(helpOf("goals create", "matcher")).map((shape) =>
			Schema.decodeSync(Schema.fromJsonString(RunGoalConfig.fields.matcher))(shape),
		)
		expect(matchers).toEqual([
			{ type: "event", event_type: "<event_type>" },
			{ type: "output", path: ["<path>"], value: "<value>" },
		])
		const pollingInterval = Schema.Struct({
			every_seconds: AutomationHttpPolling.fields.every_seconds,
		})
		const polling = shapesIn(helpOf("automations create", "polling")).map((shape) =>
			Schema.decodeSync(Schema.fromJsonString(pollingInterval))(shape),
		)
		expect(polling).toEqual([{ every_seconds: 60 }, { every_seconds: 60 }])
		expect(shapesIn(helpOf("automations update", "schedule"))).toEqual([
			'{"type":"cron"}',
			'{"type":"once","at":"<at>"}',
		])
		expect(shapesIn(helpOf("eval-sets create", "graders"))).toContain('[{"type":"exact_match"}]')
		expect(shapesIn(helpOf("sessions:events send", "event"))).toContain('{"type":"user.interrupt"}')
		expect(helpOf("automations create", "nodes")).toMatch(/Types: (?:\w+, )*agent(?:, \w+)*$/u)
		expect(helpOf("agents create", "metadata")).not.toMatch(/Shape|Types:|A list/u)
		expect(helpOf("sessions create", "vault-ids")).toMatch(
			/ A list, for example \["<vault_ids>"\]$/u,
		)
		expect(helpOf("sessions create", "mcp-server-credentials")).toMatch(
			/ A list, for example \[\{"mcp_server_name":"<mcp_server_name>","credential_id":"<credential_id>"\}\]$/u,
		)
		const command = '"command":"checkfu vaults:credentials create --vault-id ID < body.yaml",'
		const example = commands.slice(commands.indexOf(command) + command.length)
		const [, text = '""'] = /^"description":("(?:[^"\\]|\\.)*")/u.exec(example) ?? []
		const [auth = ""] = String(JSON.parse(text)).replace("body.yaml holds ", "").split(" or ")
		expect(Schema.decodeSync(Schema.fromJsonString(Schema.Json))(auth)).toEqual({
			auth: {
				type: "static_secret",
				scope: { match: "exact", targets: ["<targets>"] },
				send: { type: "header", name: "<name>", value: "<value>" },
				token: "<token>",
			},
		})
	})

	it("repeats every query field a method lists as repeatable", () => {
		const commands =
			generateCliFiles(parse(openApiJson)).find((file) => file.path === "Commands.ts")?.content ??
			""
		const sessionsList = commands.slice(commands.indexOf("Only sessions whose metadata holds"))
		expect(sessionsList.slice(0, sessionsList.indexOf("FlagString("))).toContain("FlagAtLeast(0)")
	})

	it("rejects two fields mapped to the same CLI flag", () => {
		const spec = JSON.parse(openApiJson) as {
			paths: Record<string, { get: Record<string, Json> }>
		}
		spec.paths["/v1/sessions/{session_id}/events"]!.get["x-checkfu-cli"] = {
			repeatArrayField: { field: "types", flag: "limit" },
		}
		const forge = parse(JSON.stringify(spec))
		expect(() => generateCliFiles(forge)).toThrow(
			"Duplicate CLI flag --limit for GET /v1/sessions/{session_id}/events",
		)
	})

	it.each(["format", "help", "r", "no-raw-output"])(
		"rejects repeat flags that shadow the global %s flag",
		(flag) => {
			const spec = JSON.parse(openApiJson) as {
				paths: Record<string, { get: Record<string, Json> }>
			}
			spec.paths["/v1/sessions/{session_id}/events"]!.get["x-checkfu-cli"] = {
				repeatArrayField: { field: "types", flag },
			}
			expect(() => generateCliFiles(parse(JSON.stringify(spec)))).toThrow(
				`Reserved CLI flag --${flag} for GET /v1/sessions/{session_id}/events`,
			)
		},
	)

	it("refuses a query parameter with no description, which its CLI flag's help would lack", () => {
		const spec = JSON.parse(openApiJson) as {
			paths: Record<string, { get: Record<string, Json> }>
		}
		const method = spec.paths["/v1/sessions/{session_id}/events"]!.get
		const parameters = method["parameters"]
		if (!Array.isArray(parameters)) {
			throw new Error("Expected session event parameters")
		}
		method["parameters"] = [
			...parameters,
			{ name: "include_archived", in: "query", schema: { type: "boolean" } },
		]
		expect(() => generateCliFiles(parse(JSON.stringify(spec)))).toThrow(
			"Query parameter include_archived of GET /v1/sessions/{session_id}/events has no description",
		)
	})

	it("rejects a repeat flag that shadows a Boolean flag's implicit negation", () => {
		const spec = JSON.parse(openApiJson) as {
			paths: Record<string, { get: Record<string, Json> }>
		}
		const method = spec.paths["/v1/sessions/{session_id}/events"]!.get
		const parameters = method["parameters"]
		if (!Array.isArray(parameters)) {
			throw new Error("Expected session event parameters")
		}
		method["parameters"] = [
			...parameters,
			{
				name: "include_archived",
				in: "query",
				description: "Also list archived events.",
				schema: { type: "boolean" },
			},
		]
		method["x-checkfu-cli"] = { repeatArrayField: { field: "types", flag: "no-include-archived" } }
		expect(() => generateCliFiles(parse(JSON.stringify(spec)))).toThrow(
			"Duplicate CLI flag --no-include-archived for GET /v1/sessions/{session_id}/events",
		)
	})

	it("checks flags from distinct request locations even when the wire names match", () => {
		const spec = JSON.parse(openApiJson) as {
			paths: Record<string, { post: Record<string, Json> }>
		}
		spec.paths["/v1/agents/{agent_id}"]!.post["requestBody"] = {
			content: {
				"application/json": {
					schema: { type: "object", properties: { agent_id: { type: "string" } } },
				},
			},
		}
		expect(() => generateCliFiles(parse(JSON.stringify(spec)))).toThrow(
			"Duplicate CLI flag --agent-id for POST /v1/agents/{agent_id}",
		)
	})

	it("passes Cloudflare Forge CLI inspect and native TypeScript SDK generation", () => {
		const forgeBin = fileURLToPath(new URL("../node_modules/.bin/forge", import.meta.url))

		const inspected = spawnSync(forgeBin, ["inspect", "methods", "-"], {
			cwd: REPO_ROOT,
			input: openApiJson,
			encoding: "utf8",
		})
		expect(inspected.status, inspected.error?.message ?? inspected.stderr).toBe(0)
		const inspectedMethods = JSON.parse(inspected.stdout) as Array<{
			group: ReadonlyArray<string>
			name: string
			method: string
			path: string
		}>
		expect(
			inspectedMethods.map(({ group, name, method, path }) => ({ group, name, method, path })),
		).toEqual(
			parse(openApiJson).groups.flatMap((group) =>
				group.methods.map((method) => ({
					group: group.path.map((part) => part.kebab()),
					name: method.name.kebab(),
					method: method.httpMethod,
					path: method.path,
				})),
			),
		)

		const scratch = mkdtempSync(join(tmpdir(), "checkfu-forge-sdk-"))
		try {
			const sdkGen = spawnSync(forgeBin, ["generate", "-", "--target", "ts", "--out", scratch], {
				cwd: REPO_ROOT,
				input: openApiJson,
				encoding: "utf8",
			})
			expect(sdkGen.status, sdkGen.error?.message ?? sdkGen.stderr).toBe(0)
			expect(readdirSync(scratch).length).toBeGreaterThan(0)
		} finally {
			rmSync(scratch, { recursive: true, force: true })
		}
	})
})
