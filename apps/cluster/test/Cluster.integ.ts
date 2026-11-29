import { appendFileSync } from "node:fs"
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { CLUSTER_HTTP_PORT, clusterApiServiceName } from "../src/Docker/WebhooksApi.ts"

import { clusterTestRun } from "./ClusterTestRun.ts"

const run = promisify(execFile)

const APP = fileURLToPath(new URL("..", import.meta.url))
const ALCHEMY = fileURLToPath(new URL("../../../node_modules/.bin/alchemy", import.meta.url))
const FIXTURE_TOKEN = randomBytes(32).toString("hex")
const URL_BASE = `http://127.0.0.1:${CLUSTER_HTTP_PORT}`

const alchemy = async (command: "deploy" | "destroy", stage: string) => {
	await run(
		ALCHEMY,
		[command, "test/fixtures/WebhookTest.stack.ts", "--stage", stage, "--yes", "--no-input"],
		{
			cwd: APP,
			env: {
				...process.env,
				CHECKFU_CLUSTER_FIXTURE_TOKEN: FIXTURE_TOKEN,
				CHECKFU_WEBHOOK_EGRESS_URL: "https://checkfu-egress.invalid/report",
				CHECKFU_WEBHOOK_EGRESS_TOKEN: "",
			},
			maxBuffer: 64 * 1024 * 1024,
			timeout: command === "deploy" ? 360_000 : 120_000,
			killSignal: "SIGKILL",
		},
	)
}

const lifecycle = clusterTestRun({
	keep: process.env["CHECKFU_CLUSTER_KEEP"] === "1",
	record(stage) {
		const output = process.env["GITHUB_OUTPUT"]
		if (output !== undefined) {
			appendFileSync(output, `stage=${stage}\n`)
		}
	},
	execute: alchemy,
})

const docker = (args: ReadonlyArray<string>) =>
	run("docker", args, {
		timeout: 15_000,
		killSignal: "SIGKILL",
		maxBuffer: 4 * 1024 * 1024,
	})

const request = `
const [url, method, body, token] = process.argv.slice(1);
const response = await fetch(url, {
	method,
	headers: { "content-type": "application/json", "x-checkfu-cluster-fixture": token },
	body: method === "GET" ? undefined : body,
	signal: AbortSignal.timeout(5_000),
});
const text = await response.text();
process.stdout.write(JSON.stringify({ status: response.status, body: text === "" ? null : JSON.parse(text) }));
`

interface Commit {
	readonly stream: string
	readonly version: number
}

interface Delivery {
	readonly event_id: string
	readonly event_type: string
	readonly status: string
	readonly attempt_count: number
	readonly last_outcome: string | null
	readonly last_attempt_at: number | null
	readonly next_attempt_at: number | null
}

interface Answer {
	readonly status: number
	readonly body: {
		readonly commits?: ReadonlyArray<Commit>
		readonly entries?: ReadonlyArray<{ readonly id: string; readonly created_at: number }>
		readonly cursor?: string | null
		readonly _tag?: string
		readonly data?: ReadonlyArray<Delivery>
	} | null
}

const call = async (
	method: "POST" | "QUERY" | "GET",
	path: string,
	body: unknown = null,
	token = FIXTURE_TOKEN,
): Promise<Answer> => {
	const running = await docker([
		"ps",
		"--quiet",
		"--no-trunc",
		"--filter",
		`label=com.docker.swarm.service.name=${clusterApiServiceName(lifecycle.stage)}-fixture`,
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
		token,
	])
	return JSON.parse(reply.stdout) as Answer
}

const create = (id: string, url = `https://checkfu-cluster.invalid/${id}`, eventTypes = "*") =>
	call("POST", "CreateWebhookEndpoint", {
		input: {
			webhook_id: id,
			url,
			description: "",
			event_types: eventTypes,
			secret_salt: `salt-${id}`,
		},
	})

const list = (order: "asc" | "desc", atLeast: ReadonlyArray<Commit>, page = {}) =>
	call("QUERY", "ListWebhooks", { input: { order }, atLeast, ...page })

const commitsOf = (answer: Answer) => {
	expect(answer.status).toBe(200)
	const commits = answer.body?.commits
	if (commits === undefined || commits.length === 0) {
		throw new Error("A successful Webhook mutation did not return its commit receipt.")
	}
	return commits
}

const ids = (answer: Answer) => {
	expect(answer.status).toBe(200)
	expect(answer.body?.entries).toBeDefined()
	return answer.body?.entries?.map((entry) => entry.id)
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

const untilAttempted = async (webhookId: string, deadline: number): Promise<Delivery> => {
	const page = await call("GET", `webhooks/${webhookId}/deliveries`)
	const attempted = page.body?.data?.find((delivery) => delivery.attempt_count > 0)
	if (attempted !== undefined) {
		return attempted
	}
	if (Date.now() > deadline) {
		throw new Error(`No delivery attempt was recorded: ${JSON.stringify(page)}`)
	}
	await new Promise<void>((resolve) => {
		setTimeout(resolve, 1000)
	})
	return untilAttempted(webhookId, deadline)
}

describe("the Webhooks model on Effect Cluster, with its listing in the cluster's Postgres", () => {
	beforeAll(async () => {
		await lifecycle.deploy()
		await untilReady(Date.now() + 180_000)
	}, 560_000)

	afterAll(async () => {
		await lifecycle.destroy()
	}, 145_000)

	it("lists what was created, without what was deleted, in creation order", async () => {
		const created = [
			...commitsOf(await create("wh_a")),
			...commitsOf(await create("wh_b")),
			...commitsOf(await create("wh_c")),
		]
		const duplicate = await create("wh_b")
		expect(duplicate.status).toBeGreaterThanOrEqual(400)
		expect(duplicate.body?._tag).toBe("WebhookAlreadyExists")

		const deleted = commitsOf(
			await call("POST", "DeleteWebhookEndpoint", { input: { webhook_id: "wh_b" } }),
		)
		const seen = [...created, ...deleted]

		expect(ids(await list("asc", seen))).toEqual(["wh_a", "wh_c"])
		expect(ids(await list("desc", seen))).toEqual(["wh_c", "wh_a"])

		const head = await list("asc", seen, { take: 1 })
		expect(ids(head)).toEqual(["wh_a"])
		expect(head.body?.cursor).toEqual(expect.any(String))
		const tail = await list("asc", seen, { take: 1, after: head.body?.cursor })
		expect(ids(tail)).toEqual(["wh_c"])
		expect(tail.body?.cursor).toBeNull()
	}, 120_000)

	it("uses the configured egress and records its retry in Postgres", async () => {
		const subscribed = commitsOf(await create("wh_sink", "https://checkfu-cluster.invalid/hook"))
		expect(ids(await list("asc", subscribed))).toContain("wh_sink")

		expect((await call("POST", "events", null, "")).status).toBe(403)
		expect((await call("GET", "webhooks/wh_sink/deliveries", null, "")).status).toBe(403)
		const published = await call("POST", "events", {
			event_id: "evt_cluster_1",
			event_type: "agent.created",
			resource_type: "agent",
			resource_id: "agent_cluster_1",
			occurred_at: Date.now(),
		})
		expect(published.status).toBe(202)

		const attempted = await untilAttempted("wh_sink", Date.now() + 60_000)
		expect(attempted).toMatchObject({
			event_id: "evt_cluster_1",
			event_type: "agent.created",
			status: "pending",
			attempt_count: 1,
			last_outcome: "network_error",
		})
		expect(attempted.last_attempt_at).toEqual(expect.any(Number))
		expect(attempted.next_attempt_at ?? 0).toBeGreaterThan(attempted.last_attempt_at ?? 0)
	}, 120_000)

	it("projects an Automation event for Deployment and wildcard subscriptions", async () => {
		const deployment = "wh_deployment"
		const wildcard = "wh_deployment_wildcard"
		const subscribed = [
			...commitsOf(await create(deployment, undefined, "deployment.created")),
			...commitsOf(await create(wildcard)),
		]
		expect(ids(await list("asc", subscribed))).toEqual(
			expect.arrayContaining([deployment, wildcard]),
		)

		const event = {
			event_id: "evt_cluster_deployment",
			event_type: "automation.created",
			resource_type: "automation",
			resource_id: "auto_cluster",
			occurred_at: Date.now(),
		}
		expect((await call("POST", "events", event)).status).toBe(202)
		expect((await call("POST", "events", event)).status).toBe(202)
		const deadline = Date.now() + 60_000
		for (const [webhook, eventType] of [
			[deployment, "deployment.created"],
			[wildcard, "automation.created"],
		] as const) {
			await untilAttempted(webhook, deadline)
			const deliveries = await call("GET", `webhooks/${webhook}/deliveries`)
			expect(deliveries.status).toBe(200)
			expect(deliveries.body?.data).toEqual([
				expect.objectContaining({ event_id: event.event_id, event_type: eventType }),
			])
		}
	}, 120_000)
})

it("owns its cluster test stage across partial setup, retained runs, and concurrent cleanup", async () => {
	const sentinel = "cluster-existing"
	const stacks = new Set([sentinel])
	const operations: Array<[string, string]> = []
	const recorded: Array<string> = []
	const execute = async (command: "deploy" | "destroy", stage: string) => {
		operations.push([command, stage])
		if (command === "destroy") {
			stacks.delete(stage)
			return
		}
		expect(stacks.has(stage)).toBe(false)
		stacks.add(stage)
	}
	const newRun = (keep: boolean) =>
		clusterTestRun({
			keep,
			record: (stage) => {
				recorded.push(stage)
			},
			execute,
		})
	const kept = newRun(true)
	const other = newRun(false)
	const partial = clusterTestRun({
		keep: false,
		record: (stage) => {
			recorded.push(stage)
		},
		execute: async (command, stage) => {
			await execute(command, stage)
			if (command === "deploy") {
				throw new Error("Setup stopped after allocating resources.")
			}
		},
	})
	await Promise.all([kept.deploy(), other.deploy()])
	await expect(partial.deploy()).rejects.toThrow("Setup stopped")
	await Promise.all([kept.destroy(), other.destroy(), other.destroy(), partial.destroy()])
	expect(new Set(recorded).size).toBe(3)
	expect(recorded.every((stage) => /^cluster-[0-9a-f]{16}$/u.test(stage))).toBe(true)
	expect(stacks).toEqual(new Set([sentinel, kept.stage]))
	expect(operations.filter(([command]) => command === "destroy")).toEqual([
		["destroy", other.stage],
		["destroy", partial.stage],
	])

	const unrecorded = clusterTestRun({
		keep: false,
		record: () => {
			throw new Error("Unable to record the owned stage.")
		},
		execute,
	})
	await expect(unrecorded.deploy()).rejects.toThrow("Unable to record")
	await unrecorded.destroy()
	expect(operations.some(([, stage]) => stage === unrecorded.stage)).toBe(false)
})
