import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"

const [cli, baseUrl, apiKey, project, group] = process.argv.slice(2)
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
const waitForRun = async (id, status, node) => {
	const path = `automation_runs/${id}`
	const deadline = Date.now() + 15_000
	while (Date.now() < deadline) {
		const response = await fetchResource(path)
		if (response.status === 200) {
			const run = await response.json()
			if (run.status === status && (node === undefined || run.wait?.node === node)) {
				return run
			}
		} else {
			await response.body?.cancel()
			assert.equal(response.status, 503, path)
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 25)
		})
	}
	assert.fail(`${path} never reached ${status}${node === undefined ? "" : ` at ${node}`}`)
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

async function webhooks() {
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
}

async function sessions() {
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
	await fails(
		["agents", "update", ...agentId, "--current-version", "1", "--name", "Stale"],
		5,
		/409/,
	)
	assert.deepEqual(
		(await run(["agents:versions", "list", ...agentId])).data.map(({ version }) => version),
		[2, 1],
	)
	await listed(["agents", "list", "--limit", "100"], agent.id)

	const environment = await run(["environments", "create", "--name", "CLI environment"])
	const environmentId = ["--environment-id", environment.id]
	await fails(["environments", "rebuild", ...environmentId], 1, /400/)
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
	assert.equal(
		(await run(["memory-stores:memories", "retrieve", ...memoryId])).content,
		"updated 🐈",
	)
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
	const memoryVersions = await run(["memory-stores:memories:versions", "list", ...memoryId])
	assert.equal(memoryVersions.data.length, 2)
	const firstMemoryVersion = memoryVersions.data[1]
	assert.equal(
		(
			await run([
				"memory-stores:memories:versions",
				"retrieve",
				...memoryId,
				"--version-id",
				firstMemoryVersion.id,
			])
		).content,
		"hello",
	)
	const redactedMemoryVersion = await run([
		"memory-stores:memories",
		"redact",
		...memoryId,
		"--reason",
		"held a name",
		"--version-id",
		firstMemoryVersion.id,
	])
	assert.equal(redactedMemoryVersion.redacted, true)
	assert.equal(redactedMemoryVersion.content, null)

	const binary = Buffer.from([0, 255, 128, 10, 13, 0])
	const artifact = await run(["artifacts", "create"], {
		name: "CLI files",
		files: [
			{ path: "notes.txt", content: "original\n" },
			{ path: "bytes.bin", content: binary.toString("base64"), encoding: "base64" },
		],
	})
	const artifactId = ["--artifact-id", artifact.id]
	assert.match(
		(
			await run([
				"artifacts",
				"create-link",
				...artifactId,
				"--at-version",
				"1",
				"--file",
				"notes.txt",
				"--expires-in-seconds",
				"900",
			])
		).url,
		/\/download\?token=.+/u,
	)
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
		(await run(["artifacts:versions", "retrieve", ...artifactId, "--at-version", "2"])).files
			.length,
		1,
	)
	assert.deepEqual(
		(await run(["artifacts:versions", "list", ...artifactId, "--limit", "1"])).data.map(
			(version) => version.version,
		),
		[2],
	)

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
		(await run([...updateSession, "--model-spend-limit-micro-usd", "0"]))
			.model_spend_limit_micro_usd,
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
		"--model",
		"claude-sonnet-4-6",
	])
	assert.equal(selected.agent.version, 2)
	assert.deepEqual(selected.runtime, {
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
	const revokedTokens = await run(["sessions", "revoke-tokens", ...sessionId])
	assert.equal(revokedTokens.type, "session_token_revocation")
	const forkedSession = await run(["sessions", "fork", ...sessionId, "--title", "CLI Fork"])
	assert.equal(forkedSession.title, "CLI Fork")
	await fails(["sessions", "replay-turn", ...sessionId, "--turn", "99"], 4, /404/)
	const singleRun = await run([
		"sessions:runs",
		"create",
		"--session-id",
		forkedSession.id,
		"--prompt",
		"Quick CLI run",
	])
	assert.equal(singleRun.type, "session_run")
	const exporter = await run(["otel-exporters", "create", "--sample-rate", "0.25"], {
		name: "Example",
		enabled: false,
		protocol: "otlp_http_json",
		endpoint: "https://collector.example.test/v1/traces",
	})
	assert.equal(exporter.sample_rate, 0.25)
	assert.ok((await run(["otel-exporters", "list"])).data.some(({ id }) => id === exporter.id))
	const exporterArgs = ["--exporter-id", exporter.id]
	assert.deepEqual(await run(["otel-exporters", "retrieve", ...exporterArgs]), exporter)
	assert.equal((await run(["otel-exporters", "test", ...exporterArgs])).status, "delivered")
	assert.equal((await run(["otel-exporters", "delete", ...exporterArgs])).deleted, true)
	const goal = await run(["goals", "create"], {
		name: "Message",
		agent_id: agent.id,
		matcher: { type: "event", event_type: "user.message" },
	})
	assert.ok((await run(["goals", "list"])).data.some(({ id }) => id === goal.id))
	assert.deepEqual((await run(["goals", "rate", "--goal-id", goal.id])).data, [])
	assert.deepEqual(await run(["goals", "delete", "--goal-id", goal.id]), {
		id: goal.id,
		deleted: true,
	})
	const historyId = ["--history-store-id", session.id]
	const historyConfig = {
		name: "Earlier messages",
		actor: "reader",
		members: [{ type: "session", id: forkedSession.id }],
	}
	const grant = await run(["history-stores", "set", ...historyId], historyConfig)
	assert.equal(grant.id, session.id)
	assert.deepEqual(await run(["history-stores", "retrieve", ...historyId]), grant)
	const found = await run(["history-stores", "search", ...historyId, "--query", "Quick"])
	assert.deepEqual(found.matches, [])
	assert.deepEqual(found.skipped, [forkedSession.id])
	await fails(
		["history-stores", "read", ...historyId, "--session-id", forkedSession.id, "--seq", "1"],
		4,
		/404/,
	)
	assert.deepEqual(await run(["history-stores", "delete", ...historyId]), {
		id: session.id,
		deleted: true,
	})
	const statelessRun = await run([
		"runs",
		"create",
		"--agent",
		agent.id,
		"--environment-id",
		environment.id,
		"--prompt",
		"One CLI run that keeps no session",
	])
	assert.equal(statelessRun.status, "completed")
	assert.ok(Array.isArray((await run(["people", "list", "--limit", "5"])).data))
	const runIndex = await run(["runs", "list", "--group-by", "status", "--limit", "5"])
	assert.ok(Array.isArray(runIndex.data))
	assert.ok(Array.isArray(runIndex.groups))
	const activity = await run(["activity", "list", "--limit", "5"])
	assert.ok(Array.isArray(activity.data))
	assert.equal(activity.unreadable_calls, 0)
	await fails(
		[
			"runs",
			"batch",
			"--agent",
			agent.id,
			"--environment-id",
			"env_000000000000000000000000",
			"--prompt",
			"Classify {{trigger.item}}.",
			"--items",
			'["one"]',
		],
		4,
		/404/,
	)
	const failureIssues = await run(["issues", "list", "--status", "open", "--limit", "5"])
	assert.ok(Array.isArray(failureIssues.data))
	const missingIssue = ["--issue-id", "iss_000000000000000000000000"]
	await fails(["issues", "retrieve", ...missingIssue], 4, /404/)
	await fails(["issues", "update", ...missingIssue, "--status", "resolved"], 4, /404/)
	await fails(["sessions", "retrieve", "--session-id", statelessRun.session_id], 4, /404/)
	const evalSet = await run(["eval-sets", "create", "--name", "CLI eval"], {
		cases: [{ id: "one", input: "One CLI eval case", expected: "CLI" }],
		graders: [{ type: "contains" }],
	})
	assert.equal(evalSet.version, 1)
	const grownSet = await run(["eval-sets", "update", "--eval-set-id", evalSet.id], {
		cases: [
			{ id: "one", input: "One CLI eval case", expected: "CLI" },
			{ id: "two", input: "Two CLI eval cases", expected: "CLI" },
		],
	})
	assert.equal(grownSet.version, 2)
	assert.equal(
		(await run(["eval-sets", "retrieve", "--eval-set-id", evalSet.id, "--at-version", "1"])).cases
			.length,
		1,
	)
	assert.ok((await run(["eval-sets", "list"])).data.some(({ id }) => id === evalSet.id))
	const evalRun = await run([
		"eval-runs",
		"create",
		"--eval-set-id",
		evalSet.id,
		"--agent-id",
		agent.id,
		"--environment-id",
		environment.id,
	])
	assert.equal(evalRun.summary.cases, 2)
	assert.equal(evalRun.system, null)
	const trialRun = await run([
		"eval-runs",
		"create",
		"--eval-set-id",
		evalSet.id,
		"--agent-id",
		agent.id,
		"--environment-id",
		environment.id,
		"--system",
		"Answer in one word.",
	])
	assert.equal(trialRun.system, "Answer in one word.")
	const suggestedCases = await run(["agents", "suggest-eval-cases", "--agent-id", agent.id])
	assert.equal(suggestedCases.type, "eval_suggestions")
	assert.equal(suggestedCases.agent_id, agent.id)
	const instructionChanges = await run([
		"agents",
		"suggest-instructions",
		"--agent-id",
		agent.id,
		"--eval-set-id",
		evalSet.id,
	])
	assert.equal(instructionChanges.type, "instruction_suggestions")
	assert.equal(instructionChanges.eval_set_id, evalSet.id)
	const testedChanges = await run(
		["agents", "test-instruction-suggestions", "--agent-id", agent.id],
		{ eval_set_id: evalSet.id, environment_id: environment.id },
	)
	assert.equal(testedChanges.type, "instruction_suggestions")
	// The first run used the agent's current version with its own instructions, so no new run is started for it.
	assert.equal(testedChanges.baseline?.eval_run_id, evalRun.id)
	assert.equal((await run(["eval-runs", "retrieve", "--eval-run-id", evalRun.id])).id, evalRun.id)
	assert.equal(
		(await run(["eval-runs", "compare", "--eval-run-id", evalRun.id, "--with", evalRun.id]))
			.eval_set_id,
		evalSet.id,
	)
	assert.deepEqual(
		(await run(["eval-sets:runs", "list", "--eval-set-id", evalSet.id])).data.map(({ id }) => id),
		[trialRun.id, evalRun.id],
	)
	const spareSet = await run(["eval-sets", "create", "--name", "CLI spare"], {
		cases: [{ id: "one", input: "Say yes", expected: "yes" }],
		graders: [{ type: "contains" }],
	})
	assert.equal((await run(["eval-sets", "delete", "--eval-set-id", spareSet.id])).id, spareSet.id)
	await fails(["eval-sets", "retrieve", "--eval-set-id", spareSet.id], 4, /404/)
	const menu = await run(["sessions", "list-commands", "--session-id", forkedSession.id])
	assert.deepEqual(
		menu.commands.filter(({ kind }) => kind === "builtin").map(({ route }) => route),
		[`/v1/sessions/${forkedSession.id}/compact`, `/v1/sessions/${forkedSession.id}/reset-context`],
	)
	// This backend serves sessions without the agent runtime that holds a context, so both reach the API and answer 503.
	await fails(["sessions", "compact", "--session-id", forkedSession.id], 7, /503/)
	await fails(
		[
			"sessions",
			"reset-context",
			"--session-id",
			forkedSession.id,
			"--summary",
			"Start from this.",
		],
		7,
		/503/,
	)
	// A session that has had a turn takes no imported history.
	await fails(["sessions", "import-history", "--session-id", forkedSession.id], 5, /409/, {
		messages: [{ role: "user", content: [{ type: "text", text: "Said elsewhere." }] }],
		append: false,
	})
	assert.equal(
		(
			await run([
				"sessions:runs",
				"retrieve",
				"--session-id",
				forkedSession.id,
				"--run-id",
				singleRun.id,
			])
		).turn,
		singleRun.turn,
	)
	assert.equal(
		(
			await run([
				"sessions:runs",
				"diff",
				"--session-id",
				forkedSession.id,
				"--run-id",
				singleRun.id,
			])
		).type,
		"session_run_diff",
	)
	assert.ok(
		(await run(["sessions:runs", "list", "--session-id", forkedSession.id])).data.some(
			({ id }) => id === singleRun.id,
		),
	)
	assert.deepEqual(
		(await run(["sessions:inputs", "list", "--session-id", forkedSession.id])).data,
		[],
	)
	for (const action of ["cancel", "steer"]) {
		await fails(
			[
				"sessions:inputs",
				action,
				"--session-id",
				forkedSession.id,
				"--input-id",
				"sevt_never_queued",
			],
			4,
			/404/,
		)
	}
	const messaged = await run([
		"agents",
		"message",
		"--agent-id",
		agent.id,
		"--input",
		"A message to the agent",
		"--timeout-ms",
		"10000",
	])
	assert.equal(messaged.type, "agent_message")
	assert.equal(
		(await run(["sessions", "retrieve", "--session-id", messaged.session_id])).agent.id,
		agent.id,
	)
	assert.deepEqual((await run(["sessions:workspace", "list-files", ...sessionId])).data, [])
	assert.deepEqual((await run(["sessions:workspace", "list-commits", ...sessionId])).data, [])
	assert.deepEqual(
		(await run(["sessions:workspace", "search", ...sessionId, "--query", "needle"])).matches,
		[],
	)
	await assert.rejects(
		run(["sessions:workspace", "read-file", ...sessionId, "--path", "/workspace/missing.txt"]),
	)
	await assert.rejects(
		run(["sessions:workspace", "restore", ...sessionId], { commit_id: "0".repeat(64) }),
	)
	await assert.rejects(
		run([
			"sessions:workspace",
			"write-file",
			...sessionId,
			"--path",
			"/workspace/note.txt",
			"--content",
			"aGVsbG8=",
		]),
	)
	for (const args of [
		["delete-file", "--path", "/workspace/note.txt"],
		["move-file", "--from", "/workspace/note.txt", "--to", "/workspace/moved.txt"],
	]) {
		await assert.rejects(run(["sessions:workspace", ...args, ...sessionId]))
	}
	// This API has no machines to ask.
	await assert.rejects(
		run(["sessions:processes", "list", ...sessionId]),
		/workspace cannot be reached here/,
	)
	await assert.rejects(
		run(["sessions:processes", "start", ...sessionId, "--command", "true", "--cwd", "relative"]),
	)
	for (const command of ["output", "stop"]) {
		await assert.rejects(
			run(["sessions:processes", command, ...sessionId, "--process-id", "p000000000000"]),
		)
	}
	await run(["sessions", "delete", "--session-id", forkedSession.id])
	await run(["sessions", "archive", ...sessionId])
	const events = (await run(["sessions:events", "list", ...sessionId, "--limit", "100"])).data
	assert.equal(events.filter(({ type }) => type === "agent.message").length, 2)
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
	// The session never opened a browser, so there is no page to watch.
	await fails(["sessions:browser", "create-live-view", ...sessionId], 5, /409/)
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
	const trace = await run(["sessions:turns", "trace", ...sessionId, "--turn", "1"])
	assert.equal(trace.resourceSpans[0].scopeSpans[0].spans[0].name, "turn 1")
	await fails(["sessions:turns", "trace", ...sessionId, "--turn", "99"], 4, /404/)
	assert.deepEqual(await run(["sessions", "delete", ...sessionId]), {
		id: session.id,
		type: "session_deleted",
	})
	await fails(["sessions", "retrieve", ...sessionId], 4, /404/)
	await fails(["sessions:events", "list", ...sessionId], 4, /404/)

	const automation = await run(["automations", "create"], {
		name: "CLI report",
		agent: agent.id,
		environment_id: environment.id,
		initial_events: [
			{ type: "user.message", content: [{ type: "text", text: "Produce the report" }] },
		],
		schedule: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
	})
	const automationId = ["--automation-id", automation.id]
	assert.deepEqual(await run(["automations", "retrieve-state", ...automationId]), {
		revision: 0,
		values: {},
	})
	assert.deepEqual(await run(["automations", "reset-state", ...automationId]), { cleared: true })
	assert.deepEqual(await run(["automations", "retrieve-state", ...automationId]), {
		revision: 1,
		values: {},
	})
	await run(["automations", "pause", ...automationId])
	await run(["automations", "update", ...automationId, "--description", "Updated report"])
	const firstVersion = await run([
		"automations",
		"retrieve-version",
		...automationId,
		"--revision",
		"1",
	])
	assert.equal(firstVersion.type, "automation_version")
	assert.equal(firstVersion.automation_id, automation.id)
	assert.equal(firstVersion.revision, 1)
	assert.equal(firstVersion.description, automation.description)
	await run(["automations", "unpause", ...automationId])
	await run(["automations", "run", ...automationId])
	await listed(["automations", "list"], automation.id)
	assert.equal((await run(["automations", "retrieve", ...automationId])).run_count, 1)
	let runs
	for (let i = 0; i < 100; i++) {
		runs = (await run(["automations:runs", "list", ...automationId])).data
		if (runs.length) {
			break
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 10)
		})
	}
	assert.equal(runs.length, 1)
	assert.equal(
		(await run(["automations:runs", "retrieve", ...automationId, "--run", "1"])).id,
		runs[0].id,
	)
	assert.equal(
		(await run(["automation-runs", "retrieve", "--automation-run-id", runs[0].id])).automation_id,
		automation.id,
	)
	await run(["automations", "archive", ...automationId])

	const onDemand = await run(["automations", "create"], {
		name: "CLI on-demand report",
		agent: agent.id,
		environment_id: environment.id,
		initial_events: [
			{ type: "user.message", content: [{ type: "text", text: "Deploy the report" }] },
		],
	})
	assert.equal(onDemand.schedule, null)
	const onDemandId = ["--automation-id", onDemand.id]
	await listed(["automations", "list"], onDemand.id)
	const schedule = { type: "cron", expression: "0 9 * * *", timezone: "UTC" }
	const scheduled = await run(["automations", "update", ...onDemandId], { schedule })
	assert.equal(scheduled.schedule.expression, schedule.expression)
	assert.equal((await run(["automations", "pause", ...onDemandId])).status, "paused")
	assert.equal((await run(["automations", "unpause", ...onDemandId])).status, "active")
	const unscheduled = await run(["automations", "update", ...onDemandId], { schedule: null })
	assert.equal(unscheduled.schedule, null)
	assert.deepEqual(await run(["automations", "retrieve", ...onDemandId]), unscheduled)
	const manual = await run(["automations", "run", ...onDemandId])
	const manualRuns = await listed(
		["automation-runs", "list", ...onDemandId, "--trigger-type", "manual"],
		manual.id,
	)
	const recorded = await run(["automation-runs", "retrieve", "--automation-run-id", manual.id])
	assert.deepEqual(manualRuns.data, [recorded])
	assert.equal(recorded.automation_id, onDemand.id)
	assert.equal(recorded.automation_revision, unscheduled.revision)
	assert.equal(recorded.error, null)
	assert.deepEqual(recorded.trigger, { type: "manual" })
	assert.ok(recorded.session_id)
	assert.ok((await run(["automations", "archive", ...onDemandId])).archived_at)

	const graph = {
		start: "gate",
		nodes: {
			gate: {
				type: "decide",
				input: "{{trigger.body.item}}",
				question: { type: "yes_no", ask: "Keep this item?" },
				then: { yes: "review", no: null, unsure: null },
			},
			review: {
				type: "approve",
				message: "Review the result",
				then: { approved: "release", declined: null, timed_out: null },
			},
			release: {
				type: "wait",
				until: { signal: "ready", timeout: 90 },
				then: { out: "done", timed_out: null },
			},
			done: { type: "end", result: "Released {{trigger.body.item}}" },
		},
	}
	const input = { item: "keep" }
	assert.deepEqual(await run(["automations", "test-tools"], graph), { checked: 0, problems: [] })
	const workflowPreview = await run(["automations", "test"], { ...graph, trigger: { body: input } })
	assert.equal(workflowPreview.verdict, "waiting")
	assert.equal(workflowPreview.steps[0].exit, "yes")
	const selectedPreview = await run(["automations", "test"], {
		...graph,
		trigger: { body: input },
		step: { node: "done" },
	})
	assert.equal(selectedPreview.verdict, "completed")
	assert.equal(selectedPreview.result, "Released keep")
	assert.deepEqual(selectedPreview.steps, [{ node: "done", type: "end", exit: null }])

	const workflow = await run(["automations", "create"], {
		...graph,
		name: "CLI gated workflow",
		agent: agent.id,
		environment_id: environment.id,
		initial_events: [{ type: "user.message", content: [{ type: "text", text: "Review." }] }],
	})
	const workflowId = ["--automation-id", workflow.id]
	const startWorkflow = () =>
		run(["automations", "run-with-input", ...workflowId, "--idempotency-key", "workflow-input"], {
			input,
		})
	const original = await startWorkflow()
	assert.deepEqual(await startWorkflow(), original)
	assert.equal((await waitForRun(original.id, "waiting", "review")).wait.kind, "approval")
	const sample = await run(["automations", "update-sample", ...workflowId], {
		revision: 0,
		run_id: original.id,
	})
	assert.equal(sample.revision, 1)
	assert.equal(sample.sample.run_id, original.id)
	assert.deepEqual(sample.sample.delivery.body, input)
	assert.deepEqual(await run(["automations", "retrieve-sample", ...workflowId]), sample)
	assert.equal(
		(await run(["automations", "update-sample", ...workflowId], { revision: 1, run_id: null }))
			.sample,
		null,
	)
	const originalId = ["--automation-run-id", original.id]
	assert.deepEqual(await run(["automation-runs", "delivery", ...originalId]), {
		source: "manual",
		event: null,
		body: input,
	})
	assert.deepEqual(
		await run(["automation-runs", "resolve-approval", ...originalId], {
			node: "review",
			resolution: "approved",
		}),
		{ run_id: original.id, resolution: "approved" },
	)
	const waiting = await waitForRun(original.id, "waiting", "release")
	const signal = await run(["automation-runs", "signal-token", ...originalId])
	assert.equal(signal.node, "release")
	assert.equal(typeof signal.token, "string")
	assert.equal(JSON.stringify(waiting).includes(signal.token), false)
	assert.deepEqual(await run(["automation-runs", "resume", ...originalId], signal), {
		run_id: original.id,
		resolution: "received",
	})
	const released = await waitForRun(original.id, "succeeded")
	assert.equal(released.result, "Released keep")
	assert.equal(JSON.stringify(released).includes(signal.token), false)

	const gate = ["--node", "gate"]
	assert.deepEqual(
		await run([
			"automation-runs",
			"label-decision",
			...originalId,
			...gate,
			"--expected-exit",
			"yes",
		]),
		{ run_id: original.id, node: "gate", expected_exit: "yes" },
	)
	const calibration = await run(["automations", "calibration", ...workflowId, ...gate])
	assert.equal(calibration.samples, 1)
	assert.equal(calibration.ignored, 0)
	assert.deepEqual(calibration, await get(`automations/${workflow.id}/nodes/gate/calibration`))
	assert.deepEqual(await run(["automations", "clear-decision-labels", ...workflowId, ...gate]), {
		cleared: true,
	})
	assert.equal((await get(`automations/${workflow.id}/nodes/gate/calibration`)).samples, 0)

	const rerun = () =>
		run([
			"automation-runs",
			"rerun",
			...originalId,
			"--start",
			"release",
			"--idempotency-key",
			"workflow-replay",
		])
	const replay = await rerun()
	assert.deepEqual(await rerun(), replay)
	assert.equal((await waitForRun(replay.id, "waiting", "release")).rerun_of, original.id)
	await fails(
		["automation-runs", "recover", "--automation-run-id", replay.id],
		5,
		/This run did not fail/u,
	)
	assert.deepEqual(
		await run(["automation-runs", "cancel", "--automation-run-id", replay.id, "--node", "release"]),
		{ run_id: replay.id, resolution: "cancelled" },
	)
	assert.equal((await waitForRun(replay.id, "cancelled")).rerun_of, original.id)
	assert.deepEqual(await run(["automation-runs", "delete-delivery", ...originalId]), {
		deleted: true,
	})
	assert.equal((await fetchResource(`automation_runs/${original.id}/delivery`)).status, 404)
	assert.equal((await fetchResource(`automation_runs/${replay.id}/delivery`)).status, 200)
	assert.equal((await get(`automations/${workflow.id}`)).run_count, 2)

	const reviewed = await run(["artifacts", "create"], {
		name: "Reviewed CLI artifact",
		files: [{ path: "notes.txt", content: "reviewed" }],
	})
	assert.deepEqual(
		await run([
			"artifacts",
			"delete-if-version",
			"--artifact-id",
			reviewed.id,
			"--expected-version",
			String(reviewed.version),
		]),
		{ id: reviewed.id, type: "artifact_deleted" },
	)
	await run(["artifacts", "delete", ...artifactId])
	await run(["memory-stores:memories", "delete", ...memoryId], { precondition: { type: "none" } })
	await run(["memory-stores", "archive", ...storeId])
	await run(["memory-stores", "delete", ...storeId])

	const coding = await run(
		["coding-tasks", "delegate-task", "--idempotency-key", "installed-coding"],
		{
			agent: agent.id,
			repository: "https://github.com/acme/api",
			task: "Review the tests",
			mode: "patch",
			budget_micro_usd: 50_000,
		},
	)
	const codingId = ["--session-id", coding.id]
	assert.equal(coding.branch, "checkfu/" + coding.id)
	assert.equal((await run(["coding-tasks", "task-status", ...codingId])).branch, coding.branch)
	assert.deepEqual(
		(await run(["coding-tasks", "task-artifacts", ...codingId, "--kind", "patch"])).data,
		[],
	)
	await run(["automations", "archive", ...workflowId])
	await run(["agents", "archive", ...agentId])
	await run(["environments", "archive", ...environmentId])
	await run(["environments", "delete", ...environmentId])
	return createHash("sha256").update(binary).digest("hex")
}

async function administration() {
	assert.deepEqual(await run(["capabilities", "retrieve"]), await get("capabilities"))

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

	const catalogPage = await run(["catalog-entries", "list", "--limit", "1"])
	assert.equal(catalogPage.data.length, 1)
	assert.deepEqual(catalogPage, await get("catalog_entries?limit=1"))
	const catalogEntry = await run([
		"catalog-entries",
		"retrieve",
		"--catalog-entry-id",
		catalogPage.data[0].id,
	])
	assert.equal(catalogEntry.id, catalogPage.data[0].id)
	const catalogTools = await run([
		"catalog-entries:openapi-document",
		"retrieve",
		"--catalog-entry-id",
		"bamboohr",
		"--action",
		"get_employees_directory",
		"--settings",
		'{"subdomain":"acme"}',
	])
	assert.equal(catalogTools.type, "openapi_toolset")
	assert.equal(catalogTools.document.servers[0].url.includes("acme"), true)
	assert.deepEqual(
		catalogTools,
		await get(
			`catalog_entries/bamboohr/openapi_document?action=get_employees_directory&settings=${encodeURIComponent('{"subdomain":"acme"}')}`,
		),
	)

	const catalogChannels = await run(["channels", "add"])
	assert.ok(catalogChannels.some(({ id }) => id === "telegram"))
	await fails(["channels", "add", "not-a-channel"], 2, /not-a-channel is not a catalog channel/u)
	await fails(
		[
			"channels",
			"finish",
			"--token-env",
			"SLACK_BOT_TOKEN",
			"--signing-secret-env",
			"SLACK_SIGNING_SECRET",
		],
		2,
		/channel_id/u,
	)

	const workspace = await run(["workspaces", "create", "--name", "Review queue"])
	const workspaceId = ["--workspace-id", workspace.id]
	const workspacePath = `workspaces/${workspace.id}`
	const invites = (method, ...args) => ["workspaces:invites", method, ...workspaceId, ...args]
	const invitation = await run(invites("create"), { identifier: "candidate", role: "viewer" })
	assert.equal(new URL(invitation.accept_url).hash, "#" + invitation.token)
	assert.equal((await run(invites("list"))).data[0].id, invitation.id)
	assert.equal((await run(invites("delete", "--invite-id", invitation.id))).deleted, true)
	const members = (method, ...args) => ["workspaces:members", method, ...workspaceId, ...args]
	const reader = await run(members("create"), {
		identifier: "reader",
		display_name: "Reader",
		role: "viewer",
	})
	const memberId = ["--member-id", reader.id]
	assert.equal((await run(members("list"))).revision, 1)
	assert.equal((await run(members("update", ...memberId), { role: "member" })).role, "member")
	assert.equal((await run(members("delete", ...memberId))).deleted, true)
	assert.equal((await run(members("sync"), { revision: 3, watermark: 1, members: [] })).revision, 4)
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

	let rewrap = await run(["custody", "rewrap", "--direction", "rotate"])
	while (rewrap.next_cursor !== null) {
		assert.equal(rewrap.type, "custody_rewrap")
		rewrap = await run([
			"custody",
			"rewrap",
			"--direction",
			"rotate",
			"--cursor",
			rewrap.next_cursor,
		])
	}
	assert.deepEqual([rewrap.updated, rewrap.locked], [0, 0])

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
	await run([
		"budgets",
		"update",
		...budgetId,
		"--name",
		"CLI updated cap",
		"--soft-limit",
		"300000",
	])
	assert.equal((await get(budgetPath)).name, "CLI updated cap")
	await listed(["budgets", "list"], budget.id)
	assert.equal((await run(["budgets", "pause", ...budgetId])).status, "paused")
	assert.equal((await run(["budgets", "resume", ...budgetId])).status, "active")
	assert.equal((await run(["budgets", "archive", ...budgetId])).status, "archived")
	const decided = await run([
		"decisions",
		"create",
		"--decisions",
		JSON.stringify([{ input: "Refund my order.", question: { type: "yes_no", ask: "A refund?" } }]),
	])
	assert.equal(decided.type, "decision_list")
	assert.equal(decided.decisions.length, 1)
	assert.ok(["yes", "no", "unsure"].includes(decided.decisions[0].answer))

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

	const supportAgent = [
		"agents",
		"put-by-key",
		"--key",
		"cli-support",
		"--name",
		"Keyed",
		"--model",
		"gpt-4o-mini",
	]
	const keyedAgent = await run(supportAgent)
	assert.deepEqual(await run(supportAgent), keyedAgent)
	assert.deepEqual(await run(["agents", "get-by-key", "--key", "cli-support"]), keyedAgent)
	const drafting = await run(["agents", "create", "--name", "CLI draft", "--model", "gpt-4o-mini"])
	const draftingId = ["--agent-id", drafting.id]
	await fails(["agents", "publish", ...draftingId], 5, /409/)
	const drafted = await run([
		"agents",
		"update",
		...draftingId,
		"--target",
		"draft",
		"--name",
		"Drafted",
	])
	assert.equal(drafted.version, 1)
	assert.equal(drafted.draft.changes.name, "Drafted")
	const publishedDraft = await run(["agents", "publish", ...draftingId, "--current-version", "1"])
	assert.equal(publishedDraft.version, 2)
	assert.equal(publishedDraft.name, "Drafted")
	assert.equal(publishedDraft.draft, null)
	await run(["agents", "update", ...draftingId, "--target", "draft", "--name", "Candidate"])
	const experiment = ["agents", "change-experiment", ...draftingId]
	await run([...experiment, "--type", "plan", "--share", "10"])
	for (const [type, state] of [
		["apply", "draft"],
		["promote", "running"],
		["undo", "promoted"],
	]) {
		const split = await run(["agents", "experiment", ...draftingId])
		assert.equal(split.state, state)
		await run([...experiment, "--type", type, "--confirmation", split.confirmation])
	}
	assert.equal((await run(["agents", "experiment", ...draftingId])).state, "discarded")
	const profileArgs = [...draftingId, "--name", "stable"]
	assert.equal(
		(await run(["agents", "create-profile", ...profileArgs, "--at-version", "1"])).generation,
		1,
	)
	assert.equal((await run(["agents", "get-profile", ...profileArgs])).version, 1)
	assert.equal(
		(
			await run([
				"agents",
				"move-profile",
				...profileArgs,
				"--generation",
				"1",
				"--follow",
				"latest",
			])
		).version,
		4,
	)
	assert.equal((await run(["agents", "list-profiles", ...draftingId])).data[0].generation, 2)
	const agentRollback = [
		"agents",
		"rollback",
		...draftingId,
		"--current-version",
		"4",
		"--to-version",
		"1",
	]
	const restoredAgent = await run(agentRollback)
	assert.equal(restoredAgent.name, drafting.name)
	assert.equal(restoredAgent.version, 5)
	await fails(agentRollback, 5, /409/)
	await run(["agents", "archive", ...draftingId])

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
	const dockerfilePath = join(project, "Dockerfile")
	await writeFile(
		dockerfilePath,
		"FROM node:22\nRUN apt-get update && apt-get install -y ripgrep\n",
	)
	const imported = await run([
		"environments",
		"import-dockerfile",
		"--dockerfile",
		`@${dockerfilePath}`,
	])
	assert.equal(imported.base_image, "node:22")
	assert.deepEqual(imported.config.packages.apt, ["ripgrep"])

	const vault = await run(["vaults", "create", "--display-name", "CLI secrets"])
	const vaultId = ["--vault-id", vault.id]
	await run(["vaults", "update", ...vaultId, "--display-name", "Updated vault"])
	assert.equal((await run(["vaults", "retrieve", ...vaultId])).display_name, "Updated vault")
	await listed(["vaults", "list"], vault.id)
	const connectSession = await run(
		["vaults:connect-sessions", "create", ...vaultId, "--expires-in-seconds", "60"],
		{ services: ["stripe"] },
	)
	assert.equal(connectSession.type, "vault_connect_session")
	assert.match(new URL(connectSession.url).pathname, /^\/connect\/cns_tok_/u)
	await fails(
		[
			"vaults:catalog-credentials",
			"create",
			...vaultId,
			"--service",
			"no-such-service",
			"--credential",
			"api_key",
		],
		1,
		/cannot be checked/,
		{ token: "cli-catalog-token" },
	)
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
	await run([
		"vaults:credentials",
		"update",
		...credentialId,
		"--display-name",
		"Renamed credential",
	])
	assert.equal(
		(await run(["vaults:credentials", "retrieve", ...credentialId])).display_name,
		"Renamed credential",
	)
	await listed(["vaults:credentials", "list", ...vaultId], credential.id)
	await run(["vaults:credentials", "archive", ...credentialId])
	await fails(
		[
			"vaults:tool-calls",
			"create",
			...credentialId,
			"--mcp-server-url",
			"https://mcp.example.com/mcp",
			"--name",
			"search",
		],
		4,
		/404/,
	)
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

	const oauthClient = await run(
		["oauth-clients", "create", "--service", "github", "--client-id", "Iv1.cli"],
		{ client_secret: "private_oauth_client_secret_123", scopes: ["repo"] },
	)
	const oauthClientId = ["--oauth-client-id", oauthClient.id]
	assert.equal(oauthClient.type, "oauth_client")
	assert.equal(JSON.stringify(oauthClient).includes("private_oauth_client_secret_123"), false)
	assert.match(new URL(oauthClient.redirect_uri).pathname, /^\/connect\/callback\/[a-f0-9]{64}$/u)
	await fails(
		["oauth-clients", "create", "--service", "github", "--client-id", "Iv1.again"],
		5,
		/409/,
		{ client_secret: "private_oauth_client_secret_123" },
	)
	const rotatedClient = await run(
		["oauth-clients", "update", ...oauthClientId, "--display-name", "CLI GitHub app"],
		{ client_secret: "rotated_oauth_client_secret_456" },
	)
	assert.equal(JSON.stringify(rotatedClient).includes("rotated_oauth_client_secret_456"), false)
	assert.equal(
		(await run(["oauth-clients", "retrieve", ...oauthClientId])).display_name,
		"CLI GitHub app",
	)
	await listed(["oauth-clients", "list", "--service", "github"], oauthClient.id)
	assert.deepEqual(await run(["oauth-clients", "delete", ...oauthClientId]), {
		id: oauthClient.id,
		type: "oauth_client_deleted",
	})

	const child = await run(["automations", "create"], {
		name: "CLI workflow check",
		start: "done",
		nodes: { done: { type: "end", result: "Ready" } },
	})
	const childId = ["--automation-id", child.id]
	const draftOf = () => run(["automations", "retrieve-draft", ...childId])
	const proposed = {
		name: child.name,
		start: "done",
		nodes: { done: { type: "end", result: "Ready to publish" } },
	}
	const saveDraft = async (revision) => {
		// JSON is valid YAML, but a block document also exercises the CLI's YAML body reader.
		const input = `revision: ${revision}
base_revision: ${child.revision}
definition:
  name: ${JSON.stringify(proposed.name)}
  start: done
  nodes:
    done:
      type: end
      result: ${JSON.stringify(proposed.nodes.done.result)}
`
		return JSON.parse((await raw(["automations", "save-draft", ...childId], input)).stdout)
	}
	assert.deepEqual((await draftOf()).draft, { status: "empty" })
	const firstDraft = await saveDraft(0)
	assert.equal(firstDraft.draft.definition.nodes.done.result, "Ready to publish")
	const discarded = await run(["automations", "discard-draft", ...childId], {
		revision: firstDraft.revision,
	})
	assert.deepEqual(discarded.draft, { status: "empty" })
	const secondDraft = await saveDraft(discarded.revision)
	assert.equal((await run(["automations", "retrieve", ...childId])).nodes.done.result, "Ready")
	const publication = await run(["automations", "publish-draft", ...childId], {
		revision: secondDraft.revision,
	})
	assert.equal(publication.revision, child.revision + 1)
	assert.equal(
		(await run(["automations", "retrieve", ...childId])).nodes.done.result,
		"Ready to publish",
	)
	assert.deepEqual((await draftOf()).draft, { status: "empty" })
	const restored = await run(["automations", "restore-draft", ...childId], {
		revision: publication.draft_revision,
		base_revision: publication.revision,
		source_revision: child.revision,
	})
	assert.equal(restored.draft.source_revision, child.revision)
	assert.equal(restored.draft.definition.nodes.done.result, "Ready")
	const parent = await run(["automations", "create"], {
		name: "CLI workflow output",
		start: "check",
		nodes: {
			check: { type: "run", automation_id: child.id, then: { out: "done", error: null } },
			done: { type: "end", result: "{{nodes.check.output.result}}" },
		},
	})
	const parentRun = await run(["automations", "run", "--automation-id", parent.id])
	const checked = await waitForRun(parentRun.id, "succeeded")
	const { output: childOutput } = await run([
		"automation-runs",
		"step-output",
		"--automation-run-id",
		parentRun.id,
		"--position",
		"1",
	])
	assert.equal(childOutput.status, "succeeded")
	assert.equal(childOutput.result, "Ready to publish")
	assert.deepEqual(childOutput, checked.steps[0].output)
	const noBatch = await run([
		"automation-runs",
		"batch-items",
		"--automation-run-id",
		parentRun.id,
		"--node",
		"check",
	])
	assert.deepEqual(noBatch.data, [])
	assert.deepEqual(noBatch.summary, { started: 0, running: 0, done: 0, failed: 0 })
	const rollback = await run(["automations", "publish-draft", ...childId], {
		revision: restored.revision,
	})
	assert.equal(rollback.revision, publication.revision + 1)
	const publishedVersion = await run([
		"automations",
		"retrieve-version",
		...childId,
		"--revision",
		String(publication.revision),
	])
	assert.equal(publishedVersion.nodes.done.result, "Ready to publish")
	const rolledBack = await run(["automations", "run", ...childId])
	const rollbackRun = await waitForRun(rolledBack.id, "succeeded")
	assert.equal(rollbackRun.automation_revision, rollback.revision)
	assert.equal(rollbackRun.result, "Ready")
	const repeatedRollback = await run([
		"automation-runs",
		"rerun",
		"--automation-run-id",
		rolledBack.id,
	])
	const repeatedRollbackRun = await waitForRun(repeatedRollback.id, "succeeded")
	assert.equal(repeatedRollbackRun.rerun_of, rolledBack.id)
	assert.equal(repeatedRollbackRun.result, "Ready")
	assert.equal(repeatedRollbackRun.session_id, null)

	const articleWorkflow = await run(["automations", "create"], {
		name: "CLI workflow recovery",
		start: "send",
		nodes: {
			send: {
				type: "http",
				method: "POST",
				url: "https://publisher.example.com/articles",
				then: { out: "check", error: null },
			},
			check: {
				type: "http",
				method: "GET",
				url: "https://publisher.example.com/articles/{{nodes.send.output.body.id}}",
				then: { out: "done", error: null },
			},
			done: { type: "end", result: "{{nodes.check.output.body.state}}" },
		},
	})
	const articleWorkflowId = ["--automation-id", articleWorkflow.id]
	const failed = await run(["automations", "run", ...articleWorkflowId])
	const failedRun = await waitForRun(failed.id, "failed")
	assert.deepEqual(failedRun.recoverable_step, { node: "check", position: 2 })
	const replacement = await run(["automations", "update", ...articleWorkflowId], {
		start: "done",
		nodes: { done: { type: "end", result: "A new publication" } },
	})
	assert.equal(replacement.revision, articleWorkflow.revision + 1)
	const recover = () =>
		run([
			"automation-runs",
			"recover",
			"--automation-run-id",
			failed.id,
			"--idempotency-key",
			"check-publication",
		])
	const resumed = await recover()
	assert.equal((await recover()).id, resumed.id)
	await waitForRun(resumed.id, "succeeded")
	const recovered = await run(["automation-runs", "retrieve", "--automation-run-id", resumed.id])
	assert.equal(recovered.automation_revision, articleWorkflow.revision)
	assert.deepEqual(recovered.recovered_from, {
		run_id: failed.id,
		run: failedRun.run,
		node: "check",
		position: 2,
	})
	assert.equal(recovered.result, "Published")
	assert.deepEqual(
		recovered.steps.map(({ node }) => node),
		["check", "done"],
	)

	await webhooks()

	const uploadedBytes = Buffer.from(
		Array.from({ length: 200_000 }, (_, index) => (index * 31) % 251),
	)
	const uploadPath = join(project, "upload.bin")
	await writeFile(uploadPath, uploadedBytes)
	const file = await run(["files", "upload", uploadPath, "--filename", "data.bin"])
	const fileId = ["--file-id", file.id]
	assert.match(
		(await run(["files", "create-link", ...fileId, "--expires-in-seconds", "900"])).url,
		/\/download\?token=.+/u,
	)
	assert.equal(file.size, uploadedBytes.byteLength)
	assert.equal(file.sha256, createHash("sha256").update(uploadedBytes).digest("hex"))
	assert.equal((await get(`files/${file.id}`)).filename, "data.bin")
	assert.equal(
		(await run(["files", "retrieve", ...fileId])).content_type,
		"application/octet-stream",
	)
	await listed(["files", "list"], file.id)
	const downloadPath = join(project, "download.bin")
	await run(["files", "download", ...fileId, "--output", downloadPath])
	assert.deepEqual(await readFile(downloadPath), uploadedBytes)
	await fails(["files", "download", ...fileId, "--output", downloadPath], 2, /already exists/)
	await run(["files", "delete", ...fileId])
	await fails(["files", "retrieve", ...fileId], 4, /404/)
	const partUpload = await run([
		"files",
		"create-upload",
		"--filename",
		"parts.bin",
		"--size",
		"10",
	])
	const partUploadId = ["--file-id", partUpload.id]
	assert.deepEqual((await run(["files", "retrieve-upload", ...partUploadId])).uploaded_parts, [])
	await fails(
		["files", "complete-upload", ...partUploadId, "--sha256", "0".repeat(64)],
		5,
		/missing parts 1/,
	)

	await run(["vaults", "archive", ...vaultId])
	await run(["vaults", "delete", ...vaultId])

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

	const skillEnvironment = await run(["environments", "create", "--name", "Reading room"])
	const channelFile = join(authored, "channels", "assistant.yaml")
	await mkdir(join(authored, "channels"), { recursive: true })
	await writeFile(
		channelFile,
		`channel: telegram\nagent: ../agents/assistant.md\nenvironment: ${skillEnvironment.id}\ntoken_env: CHECKFU_RELEASE_UNSET_BOT_TOKEN\n`,
	)
	const channelPlan = (await run(["apply", channelFile, "--dry-run"])).find(
		({ file }) => file === "./channels/assistant.yaml",
	)
	assert.equal(channelPlan.action, "blocked")
	assert.match(channelPlan.reason, /CHECKFU_RELEASE_UNSET_BOT_TOKEN \(token_env\) is not set/u)
	await fails(["apply", channelFile, "--yes"], 2, /CHECKFU_RELEASE_UNSET_BOT_TOKEN/u)
	await rm(join(authored, "channels"), { recursive: true })
	const skill = await run(["artifacts", "create"], {
		name: "Reading instructions",
		files: [
			{
				path: "SKILL.md",
				content:
					"---\nname: reading-list\ndescription: Sort reading lists by title.\n---\nKeep every title.\n",
			},
		],
	})
	const automationFile = join(authored, "automation.yaml")
	const writeSkillAutomation = (name, version) =>
		writeFile(
			automationFile,
			JSON.stringify({
				name,
				agent: authoredId,
				environment_id: skillEnvironment.id,
				initial_events: [
					{ type: "user.message", content: [{ type: "text", text: "Sort my list." }] },
				],
				resources: [{ type: "skill", artifact_id: skill.id, version }],
			}),
		)
	const preview = async () => (await run(["apply", automationFile, "--dry-run"]))[0]
	const save = ["apply", automationFile, "--yes"]
	const lockFile = join(authored, "checkfu-lock.json")
	const originalLock = await readFile(lockFile, "utf8")
	const existingAutomations = (await get("automations?limit=100")).data.map(({ id }) => id)

	await writeSkillAutomation("Read in the morning")
	assert.equal((await preview()).action, "create")
	await run(["artifacts:versions", "create", "--artifact-id", skill.id], {
		version: 1,
		files: [{ path: "README.md", content: "This version has no skill." }],
	})
	const blockedCreate = await preview()
	assert.equal(blockedCreate.action, "blocked")
	assert.match(blockedCreate.reason, /version 2.*no SKILL\.md/)
	await fails(save, 2, /version 2.*no SKILL\.md/)
	assert.equal(await readFile(lockFile, "utf8"), originalLock)
	assert.deepEqual(
		(await get("automations?limit=100")).data.map(({ id }) => id),
		existingAutomations,
	)

	await writeSkillAutomation("Read in the morning", 1)
	assert.equal((await preview()).action, "create")
	const [{ id: skillAutomationId }] = await run(save)
	const skillAutomationPath = `automations/${skillAutomationId}`
	const savedAutomation = await get(skillAutomationPath)
	assert.equal(savedAutomation.name, "Read in the morning")
	assert.deepEqual(savedAutomation.resources, [
		{ type: "skill", artifact_id: skill.id, version: 1 },
	])
	const savedLock = await readFile(lockFile, "utf8")

	await writeSkillAutomation("Read in the evening")
	const blockedUpdate = await preview()
	assert.equal(blockedUpdate.action, "blocked")
	assert.match(blockedUpdate.reason, /version 2.*no SKILL\.md/)
	await fails(save, 2, /version 2.*no SKILL\.md/)
	assert.equal(await readFile(lockFile, "utf8"), savedLock)
	const afterRefusal = await get(skillAutomationPath)
	assert.equal(afterRefusal.name, savedAutomation.name)
	assert.equal(afterRefusal.revision, savedAutomation.revision)
	assert.deepEqual(afterRefusal.resources, savedAutomation.resources)

	await writeSkillAutomation("Read in the evening", 1)
	assert.equal((await preview()).action, "update")
	await run(save)
	const updatedAutomation = await get(skillAutomationPath)
	assert.equal(updatedAutomation.name, "Read in the evening")
	assert.equal(updatedAutomation.revision, savedAutomation.revision + 1)
	assert.deepEqual(updatedAutomation.resources, savedAutomation.resources)
}

if (group === "webhooks") {
	await webhooks()
} else {
	const binary_sha256 = group === "sessions" ? await sessions() : await administration()
	process.stdout.write(
		JSON.stringify({
			commands: [...covered].sort((a, b) => a.localeCompare(b)),
			binary_sha256,
		}),
	)
}
