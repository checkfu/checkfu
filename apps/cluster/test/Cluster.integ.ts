import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { CLUSTER_HTTP_PORT, clusterApiServiceName } from "../src/Docker/WebhooksApi.ts"

const run = promisify(execFile)

const APP = fileURLToPath(new URL("..", import.meta.url))
const ALCHEMY = fileURLToPath(new URL("../../../node_modules/.bin/alchemy", import.meta.url))
const STAGE = process.env["CHECKFU_CLUSTER_STAGE"] ?? `cluster${Date.now().toString(36)}`
const KEEP = process.env["CHECKFU_CLUSTER_KEEP"] === "1"
const URL_BASE = `http://127.0.0.1:${CLUSTER_HTTP_PORT}`

const alchemy = (command: "deploy" | "destroy") =>
	run(ALCHEMY, [command, "alchemy.run.ts", "--stage", STAGE, "--yes", "--no-input"], {
		cwd: APP,
		maxBuffer: 64 * 1024 * 1024,
		timeout: command === "deploy" ? 360_000 : 120_000,
		killSignal: "SIGKILL",
	})

const docker = (args: ReadonlyArray<string>) =>
	run("docker", args, {
		timeout: 15_000,
		killSignal: "SIGKILL",
		maxBuffer: 4 * 1024 * 1024,
	})

const request = `
const [url, method, body] = process.argv.slice(1);
const response = await fetch(url, {
	method,
	headers: { "content-type": "application/json" },
	body,
	signal: AbortSignal.timeout(5_000),
});
process.stdout.write(JSON.stringify({ status: response.status, body: await response.json() }));
`

interface Commit {
	readonly stream: string
	readonly version: number
}

interface Answer {
	readonly status: number
	readonly body: {
		readonly commits?: ReadonlyArray<Commit>
		readonly entries?: ReadonlyArray<{ readonly id: string; readonly created_at: number }>
		readonly cursor?: string | null
		readonly _tag?: string
	}
}

const call = async (method: "POST" | "QUERY", path: string, body: unknown): Promise<Answer> => {
	const running = await docker([
		"ps",
		"--quiet",
		"--no-trunc",
		"--filter",
		`label=com.docker.swarm.service.name=${clusterApiServiceName(STAGE)}`,
	])
	const container = running.stdout.trim()
	if (!/^[0-9a-f]{64}$/u.test(container)) {
		throw new Error("Expected one local Webhooks API task.")
	}
	const reply = await docker([
		"exec",
		container,
		"node",
		"--input-type=module",
		"-e",
		request,
		`${URL_BASE}/${path}`,
		method,
		JSON.stringify(body),
	])
	return JSON.parse(reply.stdout) as Answer
}

const create = (id: string) =>
	call("POST", "CreateWebhookEndpoint", {
		input: {
			webhook_id: id,
			url: `https://example.com/${id}`,
			description: "",
			event_types: "*",
			secret_salt: `salt-${id}`,
		},
	})

const list = (order: "asc" | "desc", atLeast: ReadonlyArray<Commit>, page = {}) =>
	call("QUERY", "ListWebhooks", { input: { order }, atLeast, ...page })

const commitsOf = (answer: Answer) => {
	expect(answer.status).toBe(200)
	const commits = answer.body.commits
	if (commits === undefined || commits.length === 0) {
		throw new Error("A successful Webhook mutation did not return its commit receipt.")
	}
	return commits
}

const ids = (answer: Answer) => {
	expect(answer.status).toBe(200)
	expect(answer.body.entries).toBeDefined()
	return answer.body.entries?.map((entry) => entry.id)
}

const untilReady = async (deadline: number): Promise<void> => {
	const last = await list("asc", []).then(
		(answer) =>
			answer.status === 200 ? undefined : `${answer.status} ${JSON.stringify(answer.body)}`,
		String,
	)
	if (last === undefined) {
		return
	}
	if (Date.now() > deadline) {
		throw new Error(`The cluster's Webhooks Api did not answer within 180 seconds: ${last}`)
	}
	await new Promise<void>((resolve) => {
		setTimeout(resolve, 1000)
	})
	return untilReady(deadline)
}

describe("the Webhooks model on Effect Cluster, with its listing in the cluster's Postgres", () => {
	beforeAll(async () => {
		await alchemy("deploy")
		await untilReady(Date.now() + 180_000)
	}, 560_000)

	afterAll(async () => {
		if (!KEEP) {
			await alchemy("destroy")
		}
	}, 145_000)

	it("lists what was created, without what was deleted, in creation order", async () => {
		const created = [
			...commitsOf(await create("wh_a")),
			...commitsOf(await create("wh_b")),
			...commitsOf(await create("wh_c")),
		]
		const duplicate = await create("wh_b")
		expect(duplicate.status).toBeGreaterThanOrEqual(400)
		expect(duplicate.body._tag).toBe("WebhookAlreadyExists")

		const deleted = commitsOf(
			await call("POST", "DeleteWebhookEndpoint", { input: { webhook_id: "wh_b" } }),
		)
		const seen = [...created, ...deleted]

		expect(ids(await list("asc", seen))).toEqual(["wh_a", "wh_c"])
		expect(ids(await list("desc", seen))).toEqual(["wh_c", "wh_a"])

		const head = await list("asc", seen, { take: 1 })
		expect(ids(head)).toEqual(["wh_a"])
		expect(head.body.cursor).toEqual(expect.any(String))
		const tail = await list("asc", seen, { take: 1, after: head.body.cursor })
		expect(ids(tail)).toEqual(["wh_c"])
		expect(tail.body.cursor).toBeNull()
	}, 120_000)
})
