import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

const [cli, baseUrl, apiKey, project] = process.argv.slice(2)
const execute = promisify(execFile)
const covered = new Set()
const raw = async (args, stdin = "") => {
	const command = args.slice(0, 2).join(" ")
	covered.add(command)
	// Keep the last attempted user action visible if the outer process deadline fires.
	// Arguments and stdin can contain secrets; trace only the command name.
	process.stderr.write(`[CLI journey] ${command}\n`)
	const child = execute(process.execPath, [cli, "--format", "json", ...args], {
		timeout: 15_000,
		maxBuffer: 4 * 1024 * 1024,
	})
	child.child.stdin.end(stdin)
	return child
}
const run = async (args, body) =>
	JSON.parse((await raw(args, body === undefined ? "" : JSON.stringify(body))).stdout)
const fails = async (args, exitCode, message, body) =>
	assert.rejects(raw(args, body === undefined ? "" : JSON.stringify(body)), (error) => {
		assert.equal(error.code, exitCode)
		assert.equal(error.stdout, "")
		assert.match(error.stderr, message)
		return true
	})
const fetchResource = (path) =>
	fetch(`${baseUrl}/v1/${path}`, {
		headers: { Authorization: `Bearer ${apiKey}` },
	})
const get = async (path) => {
	const response = await fetchResource(path)
	assert.equal(response.status, 200, path)
	return response.json()
}
const listed = async (args, id) => {
	for (let attempt = 0; attempt < 100; attempt++) {
		const page = await run(args)
		if (page.data.some((entry) => entry.id === id)) {
			return page
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 10)
		})
	}
	assert.fail(`${args.join(" ")} never listed ${id}`)
}

const modelPage = await run(["models", "list", "--limit", "1"])
assert.equal(modelPage.data.length, 1)
assert.equal(modelPage.data[0].type, "model")
assert.ok(modelPage.data[0].id.length > 0)
assert.equal(typeof modelPage.next_page, "string")
assert.deepEqual(modelPage, await get("models?limit=1"))
const nextModelPage = await run(["models", "list", "--limit", "1", "--page", modelPage.next_page])
assert.equal(nextModelPage.data.length, 1)
assert.notEqual(nextModelPage.data[0].id, modelPage.data[0].id)
const model = await run(["models", "retrieve", "--model-id", modelPage.data[0].id])
assert.deepEqual(model, modelPage.data[0])
assert.deepEqual(model, await get(`models/${encodeURIComponent(model.id)}`))

const workspace = await run(["workspaces", "create", "--name", "Review queue"])
const workspaceId = ["--workspace-id", workspace.id]
const workspacePath = `workspaces/${workspace.id}`
assert.equal(workspace.status, "active")
assert.deepEqual(await run(["workspaces", "retrieve", ...workspaceId]), await get(workspacePath))
await run([
	"workspaces",
	"update",
	...workspaceId,
	"--name",
	"Editorial queue",
	"--description",
	"Managed via CLI",
])
const updatedWorkspace = await get(workspacePath)
assert.equal(updatedWorkspace.name, "Editorial queue")
assert.equal(updatedWorkspace.description, "Managed via CLI")
await listed(["workspaces", "list"], workspace.id)
const activeWorkspaces = await listed(
	["workspaces", "list", "--name", "Editorial queue"],
	workspace.id,
)
assert.deepEqual(
	activeWorkspaces.data.map(({ id }) => id),
	[workspace.id],
)
assert.equal((await run(["workspaces", "archive", ...workspaceId])).status, "archived")
assert.equal((await get(workspacePath)).status, "archived")
await fails(
	["workspaces", "update", ...workspaceId, "--name", "Changed while archived"],
	5,
	/archived/i,
)
assert.equal((await get(workspacePath)).name, "Editorial queue")
assert.equal((await run(["workspaces", "restore", ...workspaceId])).status, "active")
assert.equal((await get(workspacePath)).status, "active")
const removedWorkspace = { id: workspace.id, type: "workspace_deleted" }
assert.deepEqual(await run(["workspaces", "delete", ...workspaceId]), removedWorkspace)
assert.deepEqual(await run(["workspaces", "delete", ...workspaceId]), removedWorkspace)
assert.equal((await fetchResource(workspacePath)).status, 404)

const namedKey = await run(["api-keys", "create", "--name", "Release journey"])
const namedKeyId = ["--api-key-id", namedKey.id]
const namedKeyPath = `api_keys/${namedKey.id}`
assert.equal(namedKey.status, "active")
assert.match(namedKey.secret, /^cfk_/)
const { secret: _secret, ...storedKey } = namedKey
assert.deepEqual(await run(["api-keys", "retrieve", ...namedKeyId]), storedKey)
assert.deepEqual(await get(namedKeyPath), storedKey)
await listed(["api-keys", "list"], namedKey.id)
const namedVerify = () =>
	fetch(`${baseUrl}/v1/auth/verify`, { headers: { Authorization: `Bearer ${namedKey.secret}` } })
assert.equal((await namedVerify()).status, 200)
assert.equal((await run(["api-keys", "archive", ...namedKeyId])).status, "archived")
assert.equal((await namedVerify()).status, 401)

const budget = await run([
	"budgets",
	"create",
	"--name",
	"CLI monthly cap",
	"--hard-limit",
	"500000",
	"--action",
	"alert",
])
const budgetId = ["--budget-id", budget.id]
const budgetPath = `budgets/${budget.id}`
assert.equal(budget.status, "active")
assert.deepEqual(await run(["budgets", "retrieve", ...budgetId]), await get(budgetPath))
await run(["budgets", "update", ...budgetId, "--name", "CLI updated cap", "--soft-limit", "300000"])
assert.equal((await get(budgetPath)).name, "CLI updated cap")
await listed(["budgets", "list"], budget.id)
assert.equal((await run(["budgets", "pause", ...budgetId])).status, "paused")
assert.equal((await run(["budgets", "resume", ...budgetId])).status, "active")
assert.equal((await run(["budgets", "archive", ...budgetId])).status, "archived")

const usageList = await run(["usage", "list"])
assert.ok(Array.isArray(usageList.data))
const usageSeries = await run(["usage", "series", "--granularity", "day"])
assert.ok(Array.isArray(usageSeries.buckets))

const auditPage = await run(["audit", "list"])
assert.ok(Array.isArray(auditPage.data))
assert.ok(auditPage.data.length > 0)
const auditVerification = await run(["audit", "verify"])
assert.equal(auditVerification.valid, true)
const auditExport = await run(["audit", "export"])
assert.ok(Array.isArray(auditExport.records))
assert.ok(auditExport.records.length > 0)

const agent = await run([
	"agents",
	"create",
	"--name",
	"CLI full journey",
	"--model",
	"gpt-4o-mini",
])
const agentId = ["--agent-id", agent.id]
await run([
	"agents",
	"update",
	...agentId,
	"--current-version",
	"1",
	"--system",
	"Exact instructions\nwith whitespace.",
])
assert.equal((await get(`agents/${agent.id}`)).version, 2)
assert.equal(
	(await run(["agents", "retrieve", ...agentId])).system,
	"Exact instructions\nwith whitespace.",
)
await fails(["agents", "update", ...agentId, "--current-version", "1", "--name", "Stale"], 5, /409/)
assert.deepEqual(
	(await run(["agents:versions", "list", ...agentId])).data.map(({ version }) => version),
	[2, 1],
)
await listed(["agents", "list", "--limit", "100"], agent.id)

const environment = await run(["environments", "create", "--name", "CLI environment"])
const environmentId = ["--environment-id", environment.id]
await run([
	"environments",
	"update",
	...environmentId,
	"--current-version",
	"1",
	"--name",
	"Updated environment",
])
assert.equal(
	(await run(["environments", "retrieve", ...environmentId])).name,
	"Updated environment",
)
await listed(["environments", "list"], environment.id)
const runnerEnvironment = await run(["environments", "create", "--name", "CLI runner"], {
	config: { type: "self_hosted" },
})
const runnerEnvironmentId = ["--environment-id", runnerEnvironment.id]
const runnerKey = await run(["environments", "create-runner-key", ...runnerEnvironmentId])
assert.match(runnerKey.key, /^ckr_/)
const keyed = await run(["environments", "retrieve", ...runnerEnvironmentId])
assert.equal(keyed.runner_key.created_at, runnerKey.created_at)
assert.equal(JSON.stringify(keyed).includes(runnerKey.key), false)
assert.equal(
	(await run(["environments", "delete-runner-key", ...runnerEnvironmentId])).runner_key,
	null,
)
await run(["environments", "delete", ...runnerEnvironmentId])

const store = await run(["memory-stores", "create", "--name", "CLI memory"])
const storeId = ["--memory-store-id", store.id]
await run(["memory-stores", "update", ...storeId, "--description", "Shared notes"])
assert.equal((await run(["memory-stores", "retrieve", ...storeId])).description, "Shared notes")
await listed(["memory-stores", "list"], store.id)
const memory = await run([
	"memory-stores:memories",
	"create",
	...storeId,
	"--path",
	"/notes/hello.md",
	"--content",
	"hello",
])
const memoryId = [...storeId, "--memory-id", memory.id]
await run([
	"memory-stores:memories",
	"update",
	...memoryId,
	"--content",
	"updated 🐈",
	"--precondition",
	JSON.stringify({ type: "content_sha256", content_sha256: memory.content_sha256 }),
])
const savedMemory = await get(`memory_stores/${store.id}/memories/${memory.id}`)
assert.equal(savedMemory.content_sha256, createHash("sha256").update("updated 🐈").digest("hex"))
assert.equal((await run(["memory-stores:memories", "retrieve", ...memoryId])).content, "updated 🐈")
await fails(
	[
		"memory-stores:memories",
		"update",
		...memoryId,
		"--content",
		"overwrite",
		"--precondition",
		JSON.stringify({ type: "content_sha256", content_sha256: memory.content_sha256 }),
	],
	5,
	/409/,
)
await listed(["memory-stores:memories", "list", ...storeId], memory.id)

const binary = Buffer.from([0, 255, 128, 10, 13, 0])
const artifact = await run(["artifacts", "create"], {
	name: "CLI files",
	files: [
		{ path: "notes.txt", content: "original\n" },
		{ path: "bytes.bin", content: binary.toString("base64"), encoding: "base64" },
	],
})
const artifactId = ["--artifact-id", artifact.id]
assert.equal((await run(["artifacts", "retrieve", ...artifactId])).version, 1)
assert.deepEqual(await run(["artifacts", "inspect-skill", ...artifactId, "--at-version", "1"]), {
	version: 1,
	ok: false,
	message: "it has no SKILL.md at its root",
})
await listed(["artifacts", "list"], artifact.id)
const downloaded = await run([
	"artifacts:versions",
	"file",
	...artifactId,
	"--at-version",
	"1",
	"--file",
	"bytes.bin",
])
assert.equal(downloaded.encoding, "base64")
assert.deepEqual(Buffer.from(downloaded.content, "base64"), binary)
await run(["artifacts:versions", "create", ...artifactId], {
	version: 1,
	files: [{ path: "notes.txt", content: "next version\n" }],
})
assert.equal((await get(`artifacts/${artifact.id}/versions/1`)).files.length, 2)
assert.equal(
	(await run(["artifacts:versions", "retrieve", ...artifactId, "--at-version", "2"])).files.length,
	1,
)
assert.deepEqual(
	(await run(["artifacts:versions", "list", ...artifactId, "--limit", "1"])).data.map(
		(version) => version.version,
	),
	[2],
)

const vault = await run(["vaults", "create", "--display-name", "CLI secrets"])
const vaultId = ["--vault-id", vault.id]
await run(["vaults", "update", ...vaultId, "--display-name", "Updated vault"])
assert.equal((await run(["vaults", "retrieve", ...vaultId])).display_name, "Updated vault")
await listed(["vaults", "list"], vault.id)
const credential = await run(["vaults:credentials", "create", ...vaultId], {
	display_name: "Example credential",
	auth: {
		type: "static_secret",
		token: "private_test_token_123",
		scope: { match: "exact", targets: ["https://mcp.example.com/mcp"] },
		send: { type: "header", name: "Authorization", value: "Bearer {token}" },
	},
})
const credentialId = [...vaultId, "--credential-id", credential.id]
assert.equal(JSON.stringify(credential).includes("private_test_token_123"), false)
await run(["vaults:credentials", "update", ...credentialId, "--display-name", "Renamed credential"])
assert.equal(
	(await run(["vaults:credentials", "retrieve", ...credentialId])).display_name,
	"Renamed credential",
)
await listed(["vaults:credentials", "list", ...vaultId], credential.id)
await run(["vaults:credentials", "archive", ...credentialId])
await run(["vaults:credentials", "delete", ...credentialId])

const providerKey = await run(["provider-credentials", "create"], {
	provider: "openai",
	display_name: "CLI model key",
	key: "private_provider_key_123",
})
const providerKeyId = ["--credential-id", providerKey.id]
assert.equal(JSON.stringify(providerKey).includes("private_provider_key_123"), false)
await run(["provider-credentials", "update", ...providerKeyId, "--display-name", "Renamed key"])
assert.equal(
	(await run(["provider-credentials", "retrieve", ...providerKeyId])).display_name,
	"Renamed key",
)
await listed(["provider-credentials", "list", "--limit", "100"], providerKey.id)
assert.deepEqual(await run(["provider-credentials", "delete", ...providerKeyId]), {
	id: providerKey.id,
	type: "provider_credential_deleted",
})

const session = await run(
	[
		"sessions",
		"create",
		"--agent",
		agent.id,
		"--environment-id",
		environment.id,
		"--model-spend-limit-micro-usd",
		"20000",
	],
	{
		resources: [
			{ type: "memory_store", memory_store_id: store.id },
			{ type: "artifact", artifact_id: artifact.id },
			{
				type: "github_repository",
				url: "https://github.com/checkfu/checkfu",
				authorization_token: "original_repository_secret",
			},
		],
	},
)
assert.equal(JSON.stringify(session).includes("original_repository_secret"), false)
assert.deepEqual((await get(`sessions/${session.id}`)).resources, session.resources)
const sessionId = ["--session-id", session.id]
const sessionPath = `sessions/${session.id}`
assert.equal((await get(sessionPath)).model_spend_limit_micro_usd, 20_000)
const updateSession = ["sessions", "update", ...sessionId]
assert.equal(
	(await run([...updateSession, "--model-spend-limit-micro-usd", "0"])).model_spend_limit_micro_usd,
	0,
)
assert.equal((await get(sessionPath)).model_spend_limit_micro_usd, 0)
await run(updateSession, { model_spend_limit_micro_usd: null })
const cleared = await get(sessionPath)
assert.equal(Object.hasOwn(cleared, "model_spend_limit_micro_usd"), false)
assert.equal(cleared.status, "idle")
assert.equal(cleared.turn, 0)
const selected = await run([
	"sessions",
	"select-runtime",
	...sessionId,
	"--harness",
	"pi",
	"--model",
	"claude-sonnet-4-6",
])
assert.equal(selected.agent.version, 2)
assert.deepEqual(selected.runtime, {
	harness: "pi",
	model: { id: "claude-sonnet-4-6" },
	generation: 1,
})
assert.equal((await run(["sessions", "retrieve", ...sessionId])).agent.version, 2)
assert.equal(
	(await run(["sessions", "update", ...sessionId, "--title", "Installed CLI"])).title,
	"Installed CLI",
)
const sessionTool = {
	type: "custom",
	name: "lookup_ticket",
	description: "Looks a ticket up",
	input_schema: { type: "object", properties: {} },
}
const toolsChanged = await run([
	"sessions",
	"update",
	...sessionId,
	"--tools",
	JSON.stringify([sessionTool]),
])
assert.deepEqual(toolsChanged.overrides.tools, [sessionTool])
const toolsReset = await run(["sessions", "update", ...sessionId, "--tools", "null"])
assert.equal(Object.hasOwn(toolsReset, "overrides"), false)
await listed(["sessions", "list"], session.id)
const resources = (await run(["sessions:resources", "list", ...sessionId])).data
assert.equal(resources.length, 3)
const repository = resources.find(({ type }) => type === "github_repository")
const resourceId = [...sessionId, "--resource-id", repository.id]
assert.equal(
	(await run(["sessions:resources", "retrieve", ...resourceId])).url,
	"https://github.com/checkfu/checkfu",
)
const replaced = await run(["sessions:resources", "update", ...resourceId], {
	authorization_token: "replacement_repository_secret",
})
assert.equal(JSON.stringify(replaced).includes("replacement_repository_secret"), false)
const addedPath = join(project, "added.txt")
await writeFile(addedPath, "Added after the session started\n")
const addedFile = await run(["files", "upload", addedPath, "--filename", "notes.txt"])
const added = await run([
	"sessions:resources",
	"add",
	...sessionId,
	"--type",
	"file",
	"--file-id",
	addedFile.id,
	"--mount-path",
	"later/notes.txt",
])
assert.equal(added.mount_path, "/mnt/session/uploads/later/notes.txt")
assert.equal((await run(["sessions:resources", "list", ...sessionId])).data.length, 4)
assert.deepEqual(
	await run(["sessions:resources", "delete", ...sessionId, "--resource-id", added.id]),
	{ id: added.id, type: "session_resource_deleted" },
)
assert.equal((await run(["sessions:resources", "list", ...sessionId])).data.length, 3)
await run(["files", "delete", "--file-id", addedFile.id])
await run(["sessions:events", "send", ...sessionId], {
	events: [
		{ type: "user.message", content: [{ type: "text", text: "A full installed CLI turn" }] },
	],
})
await raw(["sessions", "connect", session.id], "Final message without newline")
const sessionToken = await run(["sessions", "create-token", ...sessionId])
assert.match(sessionToken.token, /^ses_tok_/u)
const forkedSession = await run(["sessions", "fork", ...sessionId, "--title", "CLI Fork"])
assert.equal(forkedSession.title, "CLI Fork")
const singleRun = await run([
	"sessions",
	"create-run",
	"--session-id",
	forkedSession.id,
	"--prompt",
	"Quick CLI run",
])
assert.equal(singleRun.type, "session_run")
await run(["sessions", "delete", "--session-id", forkedSession.id])
const schedule = await run(["sessions:schedules", "create", ...sessionId], {
	name: "CLI morning routine",
	prompt: "Check pending items.",
	schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
})
const scheduleId = [...sessionId, "--schedule-id", schedule.id]
assert.equal(schedule.session_id, session.id)
assert.equal(schedule.status, "active")
await listed(["sessions:schedules", "list", ...sessionId], schedule.id)
assert.deepEqual(
	await run(["sessions:schedules", "retrieve", ...scheduleId]),
	await get(`sessions/${session.id}/schedules/${schedule.id}`),
)
const updatedSchedule = await run([
	"sessions:schedules",
	"update",
	...scheduleId,
	"--name",
	"CLI paused routine",
	"--status",
	"paused",
])
assert.equal(updatedSchedule.name, "CLI paused routine")
assert.equal(updatedSchedule.status, "paused")
const triggeredSchedule = await run([
	"sessions:schedules",
	"trigger",
	...scheduleId,
	"--idempotency-key",
	"cli-trigger-routine",
])
assert.equal(triggeredSchedule.id, schedule.id)
assert.equal(triggeredSchedule.session_id, session.id)
assert.deepEqual(await run(["sessions:schedules", "delete", ...scheduleId]), {
	id: schedule.id,
	type: "session_schedule_deleted",
})
const keyedUpsert = await run([
	"sessions",
	"upsert-by-key",
	"--session-key",
	"cli:keyed:1",
	"--agent",
	agent.id,
	"--environment-id",
	environment.id,
	"--issue-token",
])
assert.equal(keyedUpsert.type, "session_upsert")
assert.equal(keyedUpsert.created, true)
assert.match(keyedUpsert.session_token.token, /^ses_tok_/)
const keyedAgain = await run([
	"sessions",
	"upsert-by-key",
	"--session-key",
	"cli:keyed:1",
	"--agent",
	agent.id,
])
assert.equal(keyedAgain.created, false)
assert.equal(keyedAgain.session.id, keyedUpsert.session.id)
await run(["sessions", "delete", "--session-id", keyedUpsert.session.id])
const interaction = await run(["sessions:interactions", "create", ...sessionId], {
	kind: "ask_user",
	title: "CLI confirm rollout",
	prompt: "Proceed with release?",
})
const interactionId = [...sessionId, "--interaction-id", interaction.id]
assert.equal(interaction.status, "pending")
await listed(["sessions:interactions", "list", ...sessionId], interaction.id)
await listed(["interactions", "list", "--status", "pending"], interaction.id)
const resolvedInteraction = await run(["sessions:interactions", "resolve", ...interactionId], {
	resolution: { approved: true },
})
assert.equal(resolvedInteraction.status, "resolved")
await run(["sessions", "archive", ...sessionId])
const events = (await run(["sessions:events", "list", ...sessionId, "--limit", "100"])).data
assert.equal(events.filter(({ type }) => type === "agent.message").length, 3)
const stream = await raw(["sessions:events", "stream", ...sessionId])
assert.match(stream.stdout, /Final message without newline/)
const outputs = await run(["sessions:outputs", "retrieve", ...sessionId])
assert.equal(outputs.type, "session_outputs")
assert.deepEqual(outputs.files, [])
const outputHistory = await run([
	"sessions:outputs",
	"history",
	...sessionId,
	"--order",
	"desc",
	"--limit",
	"1",
])
assert.deepEqual(outputHistory, { data: [], next_page: null })
await fails(["sessions:outputs", "history", ...sessionId, "--limit", "11"], 2, /limit/)
const usage = await run(["sessions:usage", "retrieve", ...sessionId])
assert.equal(usage.scope, "recorded_requests")
assert.equal(usage.requests_started, 0)
assert.equal(usage.known_cost_micro_usd, null)
assert.equal(usage.recorded_since, null)
assert.deepEqual(await run(["sessions:usage:requests", "list", ...sessionId, "--limit", "1"]), {
	data: [],
	next_page: null,
})
await fails(["sessions:usage:requests", "list", ...sessionId, "--limit", "101"], 2, /limit/)
assert.deepEqual(await run(["sessions", "delete", ...sessionId]), {
	id: session.id,
	type: "session_deleted",
})
await fails(["sessions", "retrieve", ...sessionId], 4, /404/)
await fails(["sessions:events", "list", ...sessionId], 4, /404/)

const channel = await run(
	[
		"channels",
		"create",
		"--channel-type",
		"http",
		"--name",
		"CLI HTTP channel",
		"--agent-id",
		agent.id,
		"--session-key-template",
		"cli:{thread_id}",
	],
	{ signing_secret: "cli_channel_signing_secret_1234" },
)
const channelId = ["--channel-id", channel.id]
assert.equal(channel.channel_type, "http")
assert.equal(channel.status, "active")
assert.equal(JSON.stringify(channel).includes("cli_channel_signing_secret_1234"), false)
await listed(["channels", "list"], channel.id)
assert.deepEqual(
	await run(["channels", "retrieve", ...channelId]),
	await get(`channels/${channel.id}`),
)
const updatedChannel = await run([
	"channels",
	"update",
	...channelId,
	"--name",
	"CLI updated channel",
	"--status",
	"paused",
])
assert.equal(updatedChannel.name, "CLI updated channel")
assert.equal(updatedChannel.status, "paused")
assert.deepEqual(await run(["channels", "delete", ...channelId]), {
	id: channel.id,
	type: "channel_deleted",
})

const webhook = await run(["webhooks", "create"], {
	url: "https://hooks.example.com/checkfu",
	event_types: ["*"],
	description: "CLI webhook",
})
const webhookId = ["--webhook-id", webhook.id]
assert.match(webhook.signing_secret, /^whsec_/)
await fails(
	["webhooks", "update", ...webhookId, "--url", "http://events.example.org/reading"],
	1,
	/public HTTPS/i,
)
assert.equal((await get(`webhooks/${webhook.id}`)).url, webhook.url)
const movedWebhookUrl = "https://events.example.org/reading"
const move = await raw(["webhooks", "update", ...webhookId], `url: ${movedWebhookUrl}\n`)
assert.equal(JSON.parse(move.stdout).id, webhook.id)
await run(["webhooks", "update", ...webhookId, "--description", "Updated webhook"])
await listed(["webhooks", "list"], webhook.id)
const retrievedWebhook = await run(["webhooks", "retrieve", ...webhookId])
const persistedWebhook = await get(`webhooks/${webhook.id}`)
assert.deepEqual(retrievedWebhook, persistedWebhook)
assert.equal(persistedWebhook.url, movedWebhookUrl)
assert.deepEqual(persistedWebhook.event_types, ["*"])
assert.equal(persistedWebhook.secret_revision, webhook.secret_revision)
assert.equal(retrievedWebhook.description, "Updated webhook")
assert.equal("signing_secret" in retrievedWebhook, false)
assert.equal((await run(["webhooks", "pause", ...webhookId])).status, "paused")
assert.equal((await run(["webhooks", "resume", ...webhookId])).status, "active")
const rotated = await run(["webhooks", "rotate-secret", ...webhookId])
assert.notEqual(rotated.signing_secret, webhook.signing_secret)
const delivery = await run(["webhooks", "test", ...webhookId])
const deliveryId = [...webhookId, "--delivery-id", delivery.id]
await listed(["webhooks:deliveries", "list", ...webhookId], delivery.id)
assert.equal(
	(await run(["webhooks:deliveries", "retrieve", ...deliveryId])).event_type,
	"webhook.test",
)
const redelivered = await run(["webhooks:deliveries", "redeliver", ...deliveryId])
assert.equal(redelivered.webhook_id, webhook.id)
await run(["webhooks", "delete", ...webhookId])

const uploadedBytes = Buffer.from(Array.from({ length: 200_000 }, (_, index) => (index * 31) % 251))
const uploadPath = join(project, "upload.bin")
await writeFile(uploadPath, uploadedBytes)
const file = await run(["files", "upload", uploadPath, "--filename", "data.bin"])
const fileId = ["--file-id", file.id]
assert.equal(file.size, uploadedBytes.byteLength)
assert.equal(file.sha256, createHash("sha256").update(uploadedBytes).digest("hex"))
assert.equal((await get(`files/${file.id}`)).filename, "data.bin")
assert.equal((await run(["files", "retrieve", ...fileId])).content_type, "application/octet-stream")
await listed(["files", "list"], file.id)
const downloadPath = join(project, "download.bin")
await run(["files", "download", ...fileId, "--output", downloadPath])
assert.deepEqual(await readFile(downloadPath), uploadedBytes)
await fails(["files", "download", ...fileId, "--output", downloadPath], 2, /already exists/)
await run(["files", "delete", ...fileId])
await fails(["files", "retrieve", ...fileId], 4, /404/)

await run(["artifacts", "delete", ...artifactId])
await run(["memory-stores:memories", "delete", ...memoryId], { precondition: { type: "none" } })
await run(["memory-stores", "archive", ...storeId])
await run(["memory-stores", "delete", ...storeId])
await run(["vaults", "archive", ...vaultId])
await run(["vaults", "delete", ...vaultId])
await run(["agents", "archive", ...agentId])
await run(["environments", "archive", ...environmentId])
await run(["environments", "delete", ...environmentId])

const authored = join(project, "authored")
await mkdir(join(authored, "agents"), { recursive: true })
const agentFile = join(authored, "agents", "assistant.md")
await writeFile(
	agentFile,
	"---\nname: Authored CLI\nmodel: gpt-4o-mini\n---\nExact authored instructions.\n",
)
assert.equal((await run(["agent", "info", agentFile])).system, "Exact authored instructions.")
process.chdir(authored)
await run(["apply", ".", "--dry-run"])
await run(["apply", ".", "--yes"])
const lock = JSON.parse(await readFile(join(authored, "checkfu-lock.json"), "utf8"))
assert.equal(Object.keys(lock.resources).length, 1)
const authoredId = Object.values(lock.resources)[0].id
assert.equal((await get(`agents/${authoredId}`)).system, "Exact authored instructions.")
const noChanges = await raw(["apply", ".", "--dry-run"])
assert.match(noChanges.stdout, /unchanged/)

process.stdout.write(
	JSON.stringify({
		commands: [...covered].sort((a, b) => a.localeCompare(b)),
		binary_sha256: createHash("sha256").update(binary).digest("hex"),
	}),
)
