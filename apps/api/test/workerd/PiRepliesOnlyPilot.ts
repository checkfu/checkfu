import { open, readFile, unlink } from "node:fs/promises"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import Checkfu from "@checkfu/sdk"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS } from "./PiSessionStack.ts"
import { startAlchemyDev, TEST_API_KEY } from "./WorkerdStack.ts"

const { values } = parseArgs({
	options: {
		"config-out": { type: "string" },
		"reply-file": { type: "string" },
		"system-file": { type: "string" },
		"literal-loopback": { type: "boolean" },
		"sdk-entry": { type: "string" },
	},
})
const configOut = values["config-out"]
const replyFile = values["reply-file"]
if (!configOut || !replyFile) {
	throw new Error(
		"Usage: PiRepliesOnlyPilot.ts --config-out PATH --reply-file PATH [--system-file PATH] [--literal-loopback] [--sdk-entry PATH]",
	)
}
const replyText = await readFile(replyFile, "utf8")
if (replyText.trim().length === 0) {
	throw new Error("The fixture reply file must contain text.")
}
const systemFile = values["system-file"]
const system = systemFile === undefined ? undefined : await readFile(systemFile, "utf8")
if (system !== undefined && system.trim().length === 0) {
	throw new Error("The fixture system file must contain text.")
}
const loadSdk = async (sdkEntry: string | undefined): Promise<typeof Checkfu> => {
	if (sdkEntry === undefined) {
		return Checkfu
	}
	const sdk: unknown = await import(pathToFileURL(resolve(sdkEntry)).href)
	if (
		typeof sdk !== "object" ||
		sdk === null ||
		!("default" in sdk) ||
		typeof sdk.default !== "function"
	) {
		throw new Error("The installed SDK entry must export the Checkfu constructor.")
	}
	return sdk.default as typeof Checkfu
}
const Client = await loadSdk(values["sdk-entry"])

const shutdown = new AbortController()
process.once("SIGINT", () => shutdown.abort())
process.once("SIGTERM", () => shutdown.abort())
const stopped = new Promise<void>((done) => {
	shutdown.signal.addEventListener("abort", () => done(), { once: true })
})
let toolDeclarations = 0
let wroteConfig = false
const model = await startFakeOpenAIResponsesServer((request) => {
	toolDeclarations += request.toolNames.length
	report("model_request")
	if (request.toolNames.length !== 0) {
		process.exitCode = 1
		return { kind: "http_error", status: 422, message: "Replies-only request exposed tools." }
	}
	return { kind: "reply", text: replyText }
})
function report(type: "ready" | "model_request" | "stopped") {
	process.stdout.write(
		JSON.stringify({
			type,
			model_requests: model.requests.length,
			tool_declarations: toolDeclarations,
		}) + "\n",
	)
}

try {
	const worker = await startAlchemyDev(model.baseUrl, "http://127.0.0.1:1", undefined, {
		anthropicBaseUrl: model.baseUrl,
		openRouterBaseUrl: model.baseUrl,
		deepSeekBaseUrl: model.baseUrl,
		startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
		signal: shutdown.signal,
	})
	try {
		const base = new URL(worker.baseUrl)
		if (values["literal-loopback"]) {
			if (base.hostname === "localhost") {
				base.hostname = "127.0.0.1"
			}
			if (!["127.0.0.1", "[::1]"].includes(base.hostname)) {
				throw new Error("The fixture server did not provide a literal loopback address.")
			}
		}
		const baseUrl = base.origin
		const client = new Client({ baseUrl, apiKey: TEST_API_KEY, maxRetries: 0 })
		try {
			const agent = await client.waitForPending(
				await client.agents.create({
					name: "Local Canvas planner",
					harness: "pi",
					model: "gpt-4o-mini",
					...(system === undefined ? {} : { system }),
					replies_only: true,
					mcp_servers: [],
					tools: [],
				}),
			)
			const readback = await client.agents.retrieve(agent.id, { version: agent.version })
			if (
				readback.id !== agent.id ||
				readback.version !== agent.version ||
				readback.harness !== "pi" ||
				readback.replies_only !== true ||
				readback.tools.length !== 0 ||
				readback.mcp_servers.length !== 0 ||
				(system !== undefined && readback.system !== system)
			) {
				throw new Error(
					"The local server did not retain the pinned replies-only Agent configuration.",
				)
			}
			const environment = await client.waitForPending(
				await client.environments.create({ name: "Local Canvas planner" }),
			)
			const file = await open(configOut, "wx", 0o600)
			wroteConfig = true
			try {
				await file.chmod(0o600)
				await file.writeFile(
					JSON.stringify({
						base_url: baseUrl,
						api_key: TEST_API_KEY,
						session: {
							agent: { type: "agent", id: agent.id, version: agent.version },
							environment_id: environment.id,
						},
					}) + "\n",
				)
			} finally {
				await file.close()
			}
			report("ready")
			await stopped
		} finally {
			await client.close()
		}
	} finally {
		await worker.stop()
	}
} catch (error) {
	if (!shutdown.signal.aborted) {
		process.stderr.write(
			JSON.stringify({
				type: "startup_failed",
				error_class: error instanceof Error ? error.name : "unknown",
			}) + "\n",
		)
		process.exitCode = 1
	}
} finally {
	await model.close()
	if (wroteConfig) {
		await unlink(configOut)
	}
	report("stopped")
}
