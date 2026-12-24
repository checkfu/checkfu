import { execFileSync, spawn } from "node:child_process"
import { createHash, createHmac } from "node:crypto"
import type { ChildProcess } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type * as Schema from "effect/Schema"

export const REPO_ROOT = resolve(import.meta.dirname, "../../../..")

// workerd keeps one metadata.sqlite per Durable Object namespace directory, and every local D1
// database lives in the same namespace. Stacks that shared `.alchemy/local` opened that file
// from every dev runtime and D1 migration gateway in the job, and a busy open failed a
// migration. Each stage owns its Alchemy directory, so no two stacks share a SQLite file.
export const stageAlchemyDirectory = (stage: string): string =>
	join(tmpdir(), "checkfu-alchemy", stage)
export const TEST_API_KEY = "ck_workerd_test_key"
export const TEST_OPENAI_KEY = "sk-workerd-fake-key"
const TEST_ANTHROPIC_KEY = "sk-ant-workerd-fake-key"
export const TEST_OPENROUTER_KEY = "sk-or-v1-workerd-fake-key"
export const TEST_CLOUDFLARE_AI_KEY = "cf-ai-workerd-fake-key"
export const TEST_CUSTOM_PROVIDER_ID = "custom-local"
export const TEST_CUSTOM_API_KEY = "sk-custom-workerd-fake-key"
export const TEST_CUSTOM_HEADER_SECRET = "hdr-custom-workerd-secret"
export const TEST_GITHUB_TOKEN = "ghp_workerd_fake_token"
export const AUTH_HEADERS = {
	authorization: `Bearer ${TEST_API_KEY}`,
}

export interface SessionResource {
	readonly id: string
	readonly status: string
	readonly turn: number
	readonly archived_at: string | null
}

export interface SessionEventItem {
	readonly id: string
	readonly seq: number
	readonly type: string
	readonly processed_at?: string | null
	readonly turn?: number
	readonly reason?: string
	readonly machine?: { readonly started_at: string; readonly duration_ms: number }
	readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
	readonly is_error?: boolean
	readonly tool_use_id?: string
	readonly mcp_server_name?: string
	readonly permission_source?: string
	readonly name?: string
	readonly tool_kind?: string
	readonly input?: Schema.JsonObject
	readonly model_usage?: { readonly input_tokens: number; readonly output_tokens: number }
	readonly start_event_id?: string
	readonly stop_reason?: { readonly type: string; readonly event_ids?: ReadonlyArray<string> }
	readonly error?: {
		readonly type: string
		readonly message?: string
		readonly resource_id?: string
		readonly retry_status?: { readonly type: string }
	}
}

interface ApiRequestOptions {
	readonly signal?: AbortSignal | undefined
	readonly method?: string
	readonly body?: unknown
	readonly headers?: Readonly<Record<string, string>>
}

interface StackOutput {
	readonly stage: string
	readonly logs: ReadonlyArray<string>
	running: boolean
}

// A test that fails prints the output of every stack it used: see FailureOutput.ts.
export const stackOutputs = new Set<StackOutput>()

const LOCAL_R2_ACCESS_KEY = "alchemy-local-r2"
const LOCAL_R2_SECRET_KEY = "alchemy-local-r2-secret"

export const sha256Hex = (data: string) => createHash("sha256").update(data).digest("hex")
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest()

export const localR2 = (
	baseUrl: string,
	method: string,
	bucket: string,
	key: string,
	body = "",
) => {
	const url = new URL(`${baseUrl}/cdn-cgi/local/r2/s3/${bucket}/${key}`)
	const amzDate = new Date()
		.toISOString()
		.replaceAll(/[-:]/gu, "")
		.replace(/\.\d{3}/u, "")
	const day = amzDate.slice(0, 8)
	const payloadHash = sha256Hex(body)
	const signedHeaders = "host;x-amz-content-sha256;x-amz-date"
	const canonical = [
		method,
		url.pathname,
		"",
		`host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`,
		signedHeaders,
		payloadHash,
	].join("\n")
	const scope = `${day}/auto/s3/aws4_request`
	const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n")
	const signingKey = ["auto", "s3", "aws4_request"].reduce<Buffer>(
		(key, part) => hmac(key, part),
		hmac(`AWS4${LOCAL_R2_SECRET_KEY}`, day),
	)
	const signature = hmac(signingKey, toSign).toString("hex")
	return fetch(url, {
		method,
		headers: {
			"x-amz-content-sha256": payloadHash,
			"x-amz-date": amzDate,
			authorization: `AWS4-HMAC-SHA256 Credential=${LOCAL_R2_ACCESS_KEY}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
		},
		...(method === "PUT" ? { body } : {}),
	})
}

export const artifactBucketName = (stage: string, stack = "Checkfu"): string => {
	const saved = JSON.parse(
		readFileSync(
			join(stageAlchemyDirectory(stage), "state", stack, stage, "ArtifactBucket.json"),
			"utf8",
		),
	) as { readonly attr?: { readonly bucketName?: unknown } }
	const name = saved.attr?.bucketName
	if (typeof name !== "string") {
		throw new Error(`No bucket name in the ArtifactBucket state: ${JSON.stringify(saved)}`)
	}
	return name
}

export const sha256 = (bytes: Uint8Array): string =>
	createHash("sha256").update(bytes).digest("hex")

export const sleep = (ms: number): Promise<void> =>
	new Promise((resolve) => {
		setTimeout(resolve, ms)
	})

export const parseResponseJson = <T>(
	method: string,
	path: string,
	status: number,
	raw: string,
): T => {
	try {
		return JSON.parse(raw) as T
	} catch {
		throw new Error(`${method} ${path} returned non-JSON body (status=${status}): ${raw}`)
	}
}

interface ChildState {
	spawnError: Error | null
}

const waitForClose = async (closed: Promise<void>, timeoutMs: number): Promise<boolean> => {
	const timeout = Promise.withResolvers<boolean>()
	const timer = setTimeout(() => timeout.resolve(false), timeoutMs)
	try {
		return await Promise.race([closed.then(() => true), timeout.promise])
	} finally {
		clearTimeout(timer)
	}
}

const killWorkerProcess = (child: ChildProcess): void => {
	const pid = child.pid
	if (pid === undefined) {
		return
	}
	if (process.platform !== "win32") {
		try {
			process.kill(-pid, "SIGKILL")
			return
		} catch {
			// A missing process group can still leave a live supervisor to stop.
		}
	}
	if (child.exitCode === null && child.signalCode === null) {
		child.kill("SIGKILL")
	}
}

export const stopWorkerProcess = async (
	child: ChildProcess,
	closed: Promise<void>,
): Promise<void> => {
	const pid = child.pid
	if (pid === undefined) {
		return
	}
	if (child.exitCode === null && child.signalCode === null) {
		child.kill("SIGTERM")
	}
	if (!(await waitForClose(closed, 10_000))) {
		killWorkerProcess(child)
		if (!(await waitForClose(closed, 5000))) {
			throw new Error("The owned Worker process did not close after SIGKILL.")
		}
		return
	}
	// SIGTERM reaches only alchemy dev. Workers it started without our pipes can outlive it in its
	// process group and keep their memory for the rest of the job.
	if (process.platform !== "win32") {
		try {
			process.kill(-pid, "SIGKILL")
		} catch {
			// The group is already empty.
		}
	}
}

// Killing the process group misses an alchemy dev that `bun run` moved into its own group, and a
// restart after a crash leaves the first runtime's processes behind. Every process of a stage
// carries its ALCHEMY_DIR or `--stage <stage>`, so match those and nothing from other stages.
const escapePattern = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)

const stageProcesses = (stage: string, alchemyDirectory: string): Array<number> => {
	if (process.platform === "linux") {
		const argument = `\0--stage\0${stage}\0`
		const variable = `\0ALCHEMY_DIR=${alchemyDirectory}\0`
		return readdirSync("/proc")
			.map(Number)
			.filter((pid) => Number.isInteger(pid) && pid !== process.pid && pid !== process.ppid)
			.filter((pid) => {
				try {
					return (
						`\0${readFileSync(`/proc/${pid}/cmdline`, "latin1")}`.includes(argument) ||
						`\0${readFileSync(`/proc/${pid}/environ`, "latin1")}`.includes(variable)
					)
				} catch {
					return false
				}
			})
	}
	return [`--stage ${escapePattern(stage)}( |$)`, escapePattern(alchemyDirectory)].flatMap(
		(pattern) => {
			try {
				return execFileSync("pgrep", ["-f", "--", pattern], { encoding: "utf8", timeout: 10_000 })
					.split("\n")
					.map(Number)
					.filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
			} catch {
				return []
			}
		},
	)
}

// alchemy dev runs its Workers under a sidecar in a process group of its own, so a crash finds
// them by parentage as well as by stage.
const processTree = (root: number): Array<number> => {
	let listing: string
	try {
		listing = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", timeout: 10_000 })
	} catch {
		return []
	}
	const children = new Map<number, Array<number>>()
	for (const line of listing.split("\n")) {
		const [pid, parent] = line.trim().split(/\s+/).map(Number)
		if (pid !== undefined && parent !== undefined && Number.isInteger(pid) && pid > 0) {
			children.set(parent, [...(children.get(parent) ?? []), pid])
		}
	}
	const tree: Array<number> = []
	const pending = [root]
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		for (const child of children.get(next) ?? []) {
			tree.push(child)
			pending.push(child)
		}
	}
	return tree
}

const reapStage = (
	stage: string,
	alchemyDirectory: string,
	pids = stageProcesses(stage, alchemyDirectory),
): void => {
	if (process.platform === "win32") {
		return
	}
	for (const pid of pids) {
		try {
			process.kill(pid, "SIGKILL")
		} catch {
			// It exited after the scan.
		}
	}
}

const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
const ANSI_ESCAPE_RE = new RegExp(
	`${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}]*(?:${BEL}|${ESC}\\\\))`,
	"g",
)

export const stripAnsi = (text: string): string => text.replaceAll(ANSI_ESCAPE_RE, "")

/** Whether `message` was logged about `id`, which the logger may put on the next line. */
export const loggedAbout = (logs: ReadonlyArray<string>, message: string, id: string): boolean =>
	stripAnsi(logs.join(""))
		.split("\n")
		.some(
			(line, index, lines) =>
				line.includes(message) && `${line}${lines[index + 1] ?? ""}`.includes(id),
		)

const WORKERS = [
	"ApiWorker",
	"PiHarnessWorker",
	"CodemodeSandboxWorker",
	"TenantWorker",
	"RepoWorker",
] as const

export const boundEnv = (
	stage: string,
	worker: (typeof WORKERS)[number],
	stack = "Checkfu",
): object => {
	const saved = JSON.parse(
		readFileSync(
			join(stageAlchemyDirectory(stage), "state", stack, stage, `${worker}.json`),
			"utf8",
		),
	) as { readonly props?: { readonly env?: object } }
	return saved.props?.env ?? {}
}

export const boundNames = (
	stage: string,
	worker: (typeof WORKERS)[number],
	stack?: string,
): ReadonlyArray<string> => Object.keys(boundEnv(stage, worker, stack))

export const stageObjectInventory = (stage: string, stack: string, worker: string) => {
	const saved = JSON.parse(
		readFileSync(
			join(stageAlchemyDirectory(stage), "state", stack, stage, `${worker}.json`),
			"utf8",
		),
	) as {
		readonly attr: { readonly durableObjectNamespaces: Readonly<Record<string, string>> }
		readonly bindings: ReadonlyArray<{
			readonly data: { readonly retiringClasses?: ReadonlyArray<{ readonly className: string }> }
		}>
	}
	return {
		namespaces: Object.keys(saved.attr.durableObjectNamespaces).toSorted(),
		retiring: saved.bindings.flatMap(({ data }) =>
			(data.retiringClasses ?? []).map(({ className }) => className),
		),
	}
}

export const webhookFanoutFixture = {
	config: "apps/api/test/workerd/WebhookFanoutFixture.stack.ts",
	stack: "WebhookFanoutFixture",
	worker: "FanoutTestWorker",
}

export const lifecycleKillFixture = {
	config: "apps/api/test/workerd/LifecycleKillFixture.stack.ts",
	stack: "LifecycleKillFixture",
	worker: "LifecycleKillWorker",
}

export const outboxCrashFixture = {
	config: "apps/api/test/workerd/OutboxCrashFixture.stack.ts",
	stack: "OutboxCrashFixture",
	worker: "OutboxCrashWorker",
}

const dockerStartupLimitMs = 15_000
const dockerAttemptLimitMs = 2000
const dockerRetryDelayMs = 250

export const dockerServerVersion = (
	timeout: number,
	executable = "docker",
	args: ReadonlyArray<string> = ["version", "--format", "{{.Server.Version}}"],
) =>
	execFileSync(executable, args, {
		encoding: "utf8",
		timeout,
		killSignal: "SIGKILL",
		stdio: "pipe",
	}).trim()

const dockerStarting = (error: unknown): boolean => {
	if (!(error instanceof Error)) {
		return false
	}
	if ("code" in error && error.code === "ETIMEDOUT") {
		return true
	}
	const stderr =
		"stderr" in error && typeof error.stderr === "string" ? error.stderr : error.message
	return (
		!/permission denied|access is denied/iu.test(stderr) &&
		/cannot connect|connection refused|daemon is starting|no such file or directory|the system cannot find the file specified/iu.test(
			stderr,
		)
	)
}

export const waitForDocker = async (
	probe: (timeout: number) => string = dockerServerVersion,
	budgetMs = dockerStartupLimitMs,
): Promise<string> => {
	const deadline = performance.now() + budgetMs
	let cause: Error | undefined
	while (true) {
		const remaining = Math.floor(deadline - performance.now())
		if (remaining < 1) {
			break
		}
		try {
			const version = probe(Math.min(remaining, dockerAttemptLimitMs))
			if (version !== "" && version !== "<no value>") {
				return version
			}
			cause = new Error("Docker did not return a daemon version.")
		} catch (error) {
			cause = error instanceof Error ? error : new Error(String(error))
			if (!dockerStarting(error)) {
				break
			}
		}
		const delay = Math.min(dockerRetryDelayMs, Math.floor(deadline - performance.now()))
		if (delay > 0) {
			await sleep(delay)
		}
	}
	throw new Error("The local sandbox tests need a running Docker daemon.", { cause })
}

interface WorkerdDevOptions {
	readonly compatibleGatewayBaseUrl?: string
	readonly anthropicBaseUrl?: string
	readonly deepSeekBaseUrl?: string
	readonly openRouterBaseUrl?: string
	readonly cloudflareDecisionGateway?: { readonly account: string; readonly gateway: string }
	// A fixture that hosts the harness Workers sets `harness` so startup waits for them too.
	readonly fixture?: typeof webhookFanoutFixture & {
		readonly harness?: boolean
	}
	readonly waitForApply?: boolean
	readonly webhookEgressUrl?: string
	readonly turnTelemetryUrl?: string
	readonly lifecycleKillUrl?: string
	readonly oauthProviderUrl?: string
	readonly oauthProviderOrigin?: string
	readonly canonicalOpenAI?: boolean
	readonly useProductionMachineIdle?: boolean
	readonly vaultEncryptionKeys?: string
	readonly viteAllowedHost?: string
	readonly startupTimeoutMs?: number
	readonly signal?: AbortSignal
	readonly logs?: Array<string>
}

const startAlchemyDevOnce = async (
	openAIBaseUrl: string,
	gitHubBaseUrl: string,
	stage = `wd-${process.pid.toString(36)}-${Date.now().toString(36).slice(-4)}`,
	options?: WorkerdDevOptions,
) => {
	options?.signal?.throwIfAborted()
	const fixture = options?.fixture
	const alchemyDirectory = stageAlchemyDirectory(stage)
	const startedAt = Date.now()
	if (fixture === undefined || fixture.harness === true) {
		const start = performance.now()
		const version = await waitForDocker()
		if (process.env["CHECKFU_LOG_DOCKER_READINESS"] === "1") {
			process.stderr.write(
				`Docker daemon ${version} ready after ${Math.round(performance.now() - start)} ms.\n`,
			)
		}
	}
	options?.signal?.throwIfAborted()
	const envDir = mkdtempSync(join(tmpdir(), `checkfu-${stage}-`))
	const envFile = join(envDir, "test.env")
	const customProvidersJson = JSON.stringify({
		[TEST_CUSTOM_PROVIDER_ID]: {
			name: "Custom Local",
			format: "openai-responses",
			base_url: openAIBaseUrl,
			api_key_env: "CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_API_KEY",
			headers: { "x-tenant": "acme-tenant-tag" },
			secret_headers: { "x-custom-secret": "CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_HEADER_SECRET" },
			default_model: "custom-model-v1",
		},
		...(options?.compatibleGatewayBaseUrl === undefined
			? {}
			: {
					"fixture-messages": {
						name: "Gateway using Messages",
						format: "anthropic-messages",
						base_url: options.compatibleGatewayBaseUrl,
						auth: { type: "bearer", env: "CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_API_KEY" },
						default_model: "anthropic/claude-sonnet-4.6",
						models: { "deepseek/deepseek-v4.1-flash": {} },
					},
					"fixture-completions": {
						name: "Gateway using Chat Completions",
						format: "openai-completions",
						base_url: options.compatibleGatewayBaseUrl + "/api/v1",
						api_key_env: "CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_API_KEY",
						default_model: "openai/gpt-4o-mini",
					},
				}),
	})
	try {
		writeFileSync(
			envFile,
			[
				`CHECKFU_API_KEY=${TEST_API_KEY}`,
				...(options?.canonicalOpenAI === true ? [] : [`OPENAI_API_KEY=${TEST_OPENAI_KEY}`]),
				`ANTHROPIC_API_KEY=${TEST_ANTHROPIC_KEY}`,
				...(options?.deepSeekBaseUrl === undefined
					? []
					: [
							"DEEPSEEK_API_KEY=deepseek-test-key",
							`CHECKFU_DEEPSEEK_BASE_URL=${options.deepSeekBaseUrl}`,
						]),
				`OPENROUTER_API_KEY=${TEST_OPENROUTER_KEY}`,
				...(options?.openRouterBaseUrl === undefined
					? []
					: [`CHECKFU_OPENROUTER_BASE_URL=${options.openRouterBaseUrl}`]),
				`CLOUDFLARE_AI_API_KEY=${TEST_CLOUDFLARE_AI_KEY}`,
				...(options?.cloudflareDecisionGateway === undefined
					? []
					: [
							`CLOUDFLARE_ACCOUNT_ID=${options.cloudflareDecisionGateway.account}`,
							`CLOUDFLARE_GATEWAY_ID=${options.cloudflareDecisionGateway.gateway}`,
						]),
				`CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_API_KEY=${TEST_CUSTOM_API_KEY}`,
				`CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_HEADER_SECRET=${TEST_CUSTOM_HEADER_SECRET}`,
				`CHECKFU_PROVIDERS='${customProvidersJson}'`,
				...(options?.canonicalOpenAI === true ? [] : [`CHECKFU_OPENAI_BASE_URL=${openAIBaseUrl}`]),
				...(options?.anthropicBaseUrl === undefined
					? []
					: [`CHECKFU_ANTHROPIC_BASE_URL=${options.anthropicBaseUrl}`]),
				"CHECKFU_API_DOMAIN=none",
				"CHECKFU_MCP_DOMAIN=none",
				`CHECKFU_GITHUB_BASE_URL=${gitHubBaseUrl}`,
				`CHECKFU_GITHUB_API_BASE_URL=${gitHubBaseUrl}`,
				...(options?.useProductionMachineIdle === true ? [] : ["CHECKFU_MACHINE_IDLE=10 seconds"]),
				...(options?.oauthProviderUrl === undefined
					? []
					: [`OAUTH_PROVIDER_URL=${options.oauthProviderUrl}`]),
				...(options?.oauthProviderOrigin === undefined
					? []
					: [`OAUTH_PROVIDER_ORIGIN=${options.oauthProviderOrigin}`]),
				...(options?.webhookEgressUrl === undefined
					? []
					: [`CHECKFU_WEBHOOK_EGRESS_URL=${options.webhookEgressUrl}`]),
				...(options?.turnTelemetryUrl === undefined
					? []
					: [`CHECKFU_TURN_TELEMETRY_URL=${options.turnTelemetryUrl}`]),
				...(options?.vaultEncryptionKeys === undefined
					? []
					: [`CHECKFU_VAULT_ENCRYPTION_KEYS=${options.vaultEncryptionKeys}`]),
				...(options?.lifecycleKillUrl === undefined
					? []
					: [`CHECKFU_LIFECYCLE_KILL_URL=${options.lifecycleKillUrl}`]),
				"",
			].join("\n"),
			{ flag: "wx", mode: 0o600 },
		)
	} catch (error) {
		rmSync(envDir, { recursive: true, force: true })
		throw error
	}
	const childEnv: NodeJS.ProcessEnv = { ...process.env, ALCHEMY_DIR: alchemyDirectory }
	if (options?.viteAllowedHost !== undefined) {
		childEnv.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS = options.viteAllowedHost
	}
	delete childEnv.CHECKFU_API_KEY
	delete childEnv.OPENAI_API_KEY
	delete childEnv.ANTHROPIC_API_KEY
	delete childEnv.DEEPSEEK_API_KEY
	delete childEnv.CHECKFU_DEEPSEEK_BASE_URL
	delete childEnv.OPENROUTER_API_KEY
	delete childEnv.CLOUDFLARE_AI_API_KEY
	delete childEnv.CLOUDFLARE_API_KEY
	delete childEnv.CLOUDFLARE_GATEWAY_ID
	delete childEnv.CHECKFU_PROVIDERS
	delete childEnv.CHECKFU_PROVIDER_CATALOG
	delete childEnv.CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_API_KEY
	delete childEnv.CHECKFU_PROVIDER_SECRET_CUSTOM_LOCAL_HEADER_SECRET
	delete childEnv.CHECKFU_OPENAI_BASE_URL
	delete childEnv.CHECKFU_ANTHROPIC_BASE_URL
	delete childEnv.CHECKFU_OPENROUTER_BASE_URL
	delete childEnv.CHECKFU_CLOUDFLARE_AI_GATEWAY_BASE_URL
	delete childEnv.CHECKFU_CLOUDFLARE_WORKERS_AI_BASE_URL
	delete childEnv.CHECKFU_TURN_TELEMETRY_URL
	delete childEnv.CHECKFU_LIFECYCLE_KILL_URL
	delete childEnv.CHECKFU_API_DOMAIN
	delete childEnv.CHECKFU_MCP_DOMAIN
	delete childEnv.CHECKFU_GITHUB_BASE_URL
	delete childEnv.CHECKFU_GITHUB_API_BASE_URL
	delete childEnv.CHECKFU_MACHINE_IDLE
	delete childEnv.CHECKFU_LOCAL_DEV
	delete childEnv.CHECKFU_WEBHOOK_LOCAL_RUNTIME
	delete childEnv.CHECKFU_WEBHOOK_EGRESS_URL
	delete childEnv.CHECKFU_WEBHOOK_EGRESS_TOKEN
	delete childEnv.ALCHEMY_STAGE
	delete childEnv.ALCHEMY_PROFILE

	const alchemyBin = join(REPO_ROOT, "node_modules", ".bin", "alchemy")
	let child: ChildProcess
	try {
		// Bun loads the checkout's .env before Alchemy reads its explicit fixture file.
		child = spawn(
			"bun",
			[
				"--no-env-file",
				alchemyBin,
				"dev",
				"--stage",
				stage,
				"--no-input",
				"--env-file",
				envFile,
				...(fixture === undefined ? [] : ["--config", fixture.config]),
			],
			{
				cwd: REPO_ROOT,
				env: childEnv,
				detached: process.platform !== "win32",
				stdio: ["ignore", "pipe", "pipe"],
			},
		)
	} catch (error) {
		rmSync(envDir, { recursive: true, force: true })
		throw error
	}

	// Worker subprocesses can keep the inherited pipes open after the dev process exits.
	const closed = new Promise<void>((resolve) => {
		child.once("close", () => resolve())
	})
	const logs: Array<string> = options?.logs ?? []
	const output: StackOutput = { stage, logs, running: true }
	stackOutputs.add(output)
	let readyUrl: string | null = null
	let apiUrl: string | null = null
	let harnessUrl: string | null = null
	let startupError: Error | null = null
	const waitsForHarness = fixture === undefined || fixture.harness === true
	let harnessReady = !waitsForHarness
	let applied = options?.waitForApply !== true
	let resolveReady!: (url: string) => void
	let rejectReady!: (err: Error) => void
	const ready = new Promise<string>((res, rej) => {
		resolveReady = res
		rejectReady = rej
	})

	const inspectLine = (line: string) => {
		const clean = stripAnsi(line)
		if (clean.includes("ERROR:") && clean.includes("[PiHarnessWorker]")) {
			startupError = new Error(`Harness Worker failed during startup:\n${logs.join("")}`)
			rejectReady(startupError)
			return
		}
		if (readyUrl !== null) {
			return
		}
		const readyMessage = `[${fixture?.worker ?? "ApiWorker"}] ready at `
		const url = clean.split(readyMessage)[1]?.match(/^http:\/\/[^\s]+/)?.[0]
		if (url !== undefined) {
			apiUrl = url.replace(/\/+$/, "")
		}
		const harness = clean.split("[PiHarnessWorker] ready at ")[1]?.match(/^http:\/\/[^\s]+/)?.[0]
		if (harness !== undefined) {
			harnessUrl = harness
			harnessReady = true
		}
		if (/\bDone: \d+ succeeded\b/u.test(clean)) {
			applied = true
		}
		if (apiUrl !== null && harnessReady && applied && readyUrl === null) {
			readyUrl = apiUrl
			resolveReady(readyUrl)
		}
	}

	const makeLineListener = () => {
		let pending = ""
		return {
			onData: (chunk: Buffer) => {
				const text = chunk.toString("utf8")
				logs.push(text)
				pending += text
				const lines = pending.split(/\r?\n/)
				pending = lines.pop() ?? ""
				for (const line of lines) {
					inspectLine(line)
				}
			},
			onEnd: () => {
				if (pending.length > 0) {
					inspectLine(pending)
					pending = ""
				}
			},
		}
	}

	const stdoutListener = makeLineListener()
	const stderrListener = makeLineListener()
	const childState: ChildState = { spawnError: null }
	child.on("error", (err) => {
		childState.spawnError = err
		if (readyUrl === null) {
			rejectReady(new Error(`Failed to spawn alchemy dev: ${err.message}\n${logs.join("")}`))
		}
	})
	child.stdout?.on("data", stdoutListener.onData)
	child.stdout?.on("end", stdoutListener.onEnd)
	child.stderr?.on("data", stderrListener.onData)
	child.stderr?.on("end", stderrListener.onEnd)
	child.once("exit", (code, signal) => {
		if (readyUrl === null) {
			rejectReady(
				new Error(
					`alchemy dev exited before ready (code=${String(code)}, signal=${String(signal)})\n${logs.join("")}`,
				),
			)
		}
	})

	const startupTimer = setTimeout(() => {
		if (readyUrl === null) {
			rejectReady(new Error(`Timed out waiting for alchemy dev\n${logs.join("")}`))
		}
	}, options?.startupTimeoutMs ?? 360_000)

	let shutdown: Promise<void> | undefined
	const finish = (force: boolean) =>
		(shutdown ??= (async () => {
			output.running = false
			options?.signal?.removeEventListener("abort", aborted)
			clearTimeout(startupTimer)
			if (force) {
				// A crash stops every Worker of the stage together. Killed one group at a time, a
				// Worker could outlive another for a moment and record that Worker's failure.
				const pids =
					process.platform === "win32" || child.pid === undefined
						? []
						: [...processTree(child.pid), ...stageProcesses(stage, alchemyDirectory)]
				killWorkerProcess(child)
				reapStage(stage, alchemyDirectory, pids)
				if (!(await waitForClose(closed, 5000))) {
					throw new Error("The owned Worker process did not close after SIGKILL.")
				}
			} else {
				await stopWorkerProcess(child, closed)
			}
			reapStage(stage, alchemyDirectory)
			rmSync(envDir, { recursive: true, force: true })
		})())
	const halt = () => finish(false)
	const crash = () => finish(true)
	let stopping: Promise<void> | undefined
	const stop = () =>
		(stopping ??= halt().then(() => {
			rmSync(alchemyDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
		}))

	const aborted = () => {
		rejectReady(new Error("The Worker run was aborted.", { cause: options?.signal?.reason }))
		void stop().catch((error: unknown) => logs.push(`Worker cleanup failed: ${String(error)}`))
	}
	options?.signal?.addEventListener("abort", aborted, { once: true })
	if (options?.signal?.aborted === true) {
		aborted()
	}

	try {
		const baseUrl = await ready
		clearTimeout(startupTimer)
		const healthDeadline = Date.now() + 60_000
		let lastProbe = "No Worker replied."
		while (Date.now() < healthDeadline) {
			options?.signal?.throwIfAborted()
			if (startupError !== null) {
				throw new Error("Harness Worker failed during startup.", { cause: startupError })
			}
			if (childState.spawnError !== null) {
				throw new Error(`alchemy dev errored during health probe: ${childState.spawnError.message}`)
			}
			if (child.exitCode !== null || child.signalCode !== null) {
				throw new Error(
					`alchemy dev exited before /health became ready (code=${String(child.exitCode)}, signal=${String(child.signalCode)})\n${logs.join("")}`,
				)
			}
			const remainingMs = healthDeadline - Date.now()
			if (remainingMs <= 0) {
				break
			}
			try {
				const res = await fetch(`${baseUrl}/health`, {
					signal: AbortSignal.timeout(Math.min(10_000, remainingMs)),
				})
				void res.body?.cancel().catch(() => undefined)
				lastProbe = `GET /health returned ${res.status}.`
				if (res.status === 200) {
					if (fixture === undefined) {
						const auth = await fetch(`${baseUrl}/v1/agents`, {
							headers: AUTH_HEADERS,
							signal: AbortSignal.timeout(10_000),
						})
						void auth.body?.cancel().catch(() => undefined)
						if (auth.status !== 200) {
							lastProbe = `GET /v1/agents returned ${auth.status}.`
							await sleep(100)
							continue
						}
					}
					if (waitsForHarness) {
						if (harnessUrl === null) {
							lastProbe = "PiHarnessWorker has no URL."
							await sleep(100)
							continue
						}
						// The production harness returns 404 without a sandbox egress
						// context. This reaches its fetch handler, unlike a ready log.
						const harness = await fetch(harnessUrl, { signal: AbortSignal.timeout(10_000) })
						void harness.body?.cancel().catch(() => undefined)
						if (harness.status !== 404) {
							lastProbe = `GET PiHarnessWorker returned ${harness.status}.`
							await sleep(100)
							continue
						}
					}
					return { baseUrl, logs, stage, stop, halt, crash }
				}
			} catch (error) {
				lastProbe = String(error)
				const sleepMs = Math.min(100, healthDeadline - Date.now())
				if (sleepMs > 0) {
					await sleep(sleepMs)
				}
				continue
			}
			const sleepMs = Math.min(100, healthDeadline - Date.now())
			if (sleepMs > 0) {
				await sleep(sleepMs)
			}
		}
		throw new Error(`Worker at ${baseUrl} did not become ready. ${lastProbe}\n${logs.join("")}`)
	} catch (error_) {
		const error = withRunLog(error_, alchemyDirectory, startedAt)
		try {
			await stop()
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], "Worker startup and cleanup failed.", {
				cause: cleanupError,
			})
		}
		throw error
	}
}

// Alchemy prints a failed local D1 query as `LocalD1QueryError: [object Object]`; its run log
// keeps every record of the run, including the runtime's own output, so a failed start carries
// the records that name the real error.
export const runLogDetails = (alchemyDirectory: string, since: number): ReadonlyArray<string> => {
	const directory = join(alchemyDirectory, "log")
	let files: ReadonlyArray<string>
	try {
		files = readdirSync(directory).filter((file) => file.endsWith(".ndjson"))
	} catch {
		return []
	}
	return files.flatMap((file) =>
		readFileSync(join(directory, file), "utf8")
			.split("\n")
			.flatMap((line) => {
				try {
					const record = JSON.parse(line) as {
						readonly time?: number
						readonly level?: string
						readonly process?: string
						readonly attributes?: { readonly fqn?: string }
						readonly data?: { readonly message?: unknown; readonly cause?: unknown }
					}
					const text = [record.data?.message, record.data?.cause]
						.flatMap((part) =>
							part === undefined || part === null
								? []
								: [typeof part === "string" ? part : JSON.stringify(part)],
						)
						.join("\n")
					const notable =
						record.level === "error" ||
						record.level === "fatal" ||
						/sqlite|database is locked|LocalD1|D1_ERROR/i.test(text)
					return (record.time ?? 0) >= since && notable && text.length > 0
						? [
								`[${record.level ?? "?"} ${record.process ?? "?"}${record.attributes?.fqn === undefined ? "" : ` ${record.attributes.fqn}`}] ${text.slice(0, 2000)}`,
							]
						: []
				} catch {
					return []
				}
			}),
	)
}

const withRunLog = <E>(error: E, alchemyDirectory: string, since: number): E | Error => {
	if (!(error instanceof Error)) {
		return error
	}
	const details = runLogDetails(alchemyDirectory, since)
	if (details.length === 0) {
		return error
	}
	return new Error(`${error.message}\n\nAlchemy run log:\n${details.join("\n").slice(0, 12_000)}`, {
		cause: error,
	})
}

const mentions = (error: unknown, text: string): boolean =>
	error instanceof Error && (error.message.includes(text) || mentions(error.cause, text))

// A stack that starts while parallel journeys start or tear down their own stacks can fail its
// local D1 migration batch; the stage is already removed, so one fresh start is safe.
export const startAlchemyDev = async (
	openAIBaseUrl: string,
	gitHubBaseUrl: string,
	stage?: string,
	options?: WorkerdDevOptions,
): Promise<Awaited<ReturnType<typeof startAlchemyDevOnce>>> => {
	try {
		return await startAlchemyDevOnce(openAIBaseUrl, gitHubBaseUrl, stage, options)
	} catch (error) {
		if (
			options?.signal?.aborted === true ||
			!(mentions(error, "D1 migration batch failed") || mentions(error, "LocalD1QueryError"))
		) {
			throw error
		}
		return startAlchemyDevOnce(openAIBaseUrl, gitHubBaseUrl, stage, options)
	}
}

export const limitedTo = (allowed_hosts: ReadonlyArray<string>) => ({
	type: "cloud",
	networking: {
		type: "limited",
		allow_mcp_servers: false,
		allow_package_managers: false,
		allowed_hosts,
	},
})

export const runsScript =
	(code: string) => (req: { readonly toolOutputs: ReadonlyArray<unknown> }) =>
		req.toolOutputs.length === 0
			? ({ kind: "tool_call", name: "codemode", arguments: { code } } as const)
			: ({ kind: "reply", text: "Done." } as const)

export const userMessage = (text: string) => ({
	type: "user.message" as const,
	content: [{ type: "text" as const, text }],
})

export const apiAt = (baseUrl: () => string) => {
	const apiFetch = async (path: string, init?: ApiRequestOptions): Promise<Response> => {
		const headers = {
			...AUTH_HEADERS,
			...(init?.body === undefined ? {} : { "content-type": "application/json" }),
			...init?.headers,
		}
		return fetch(`${baseUrl()}${path}`, {
			method: init?.method ?? "GET",
			...(init?.signal === undefined ? {} : { signal: init.signal }),
			headers,
			...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
		})
	}

	const apiJson = async <T>(
		path: string,
		init?: ApiRequestOptions,
	): Promise<{ readonly status: number; readonly body: T }> => {
		const res = await apiFetch(path, init)
		const body = (await res.json()) as T
		return { status: res.status, body }
	}

	return { apiFetch, apiJson }
}
