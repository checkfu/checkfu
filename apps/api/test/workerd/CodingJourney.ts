import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type { CreateSessionBody } from "@checkfu/sdk/Api"
import { FILE_MOUNT_ROOT } from "@checkfu/sdk/Schemas"
import { expect } from "vitest"
import type { FakeOpenAIAction, FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import type { SavedOutputs } from "./PiSessionStack.ts"
import type { SessionResource } from "./WorkerdStack.ts"

const execute = promisify(execFile)
const broken = "export const sum = (a, b) => a - b\n// café\n"
const fixed = "export const sum = (a, b) => a + b\n// café\n"
const tests = [
	"import { test } from 'node:test'",
	"import assert from 'node:assert/strict'",
	"import { sum } from './sum.mjs'",
	"test('adds positive and negative numbers', () => {",
	"  assert.equal(sum(2, 3), 5)",
	"  assert.equal(sum(-2, -3), -5)",
	"  assert.equal(sum(0, 7), 7)",
	"})",
	"",
].join("\n")
const moreTests =
	tests + "test('keeps fractional values', () => assert.equal(sum(0.5, 0.25), 0.75))\n"
const workspace = "/workspace/fix"
const uploads = `${FILE_MOUNT_ROOT}/source`
const runTests =
	`node --test --test-reporter=tap ${workspace}/sum.test.mjs > ${workspace}/test-results.txt 2>&1; ` +
	`result=$?; cat ${workspace}/test-results.txt; exit "$result"`
const capture = `cp ${workspace}/sum.mjs ${workspace}/sum.test.mjs ${workspace}/test-results.txt /mnt/session/outputs/`
const tool = (name: string, args: Record<string, string>): FakeOpenAIAction => ({
	kind: "tool_call",
	name,
	arguments: args,
})

interface HistoryQuery {
	readonly order: "asc" | "desc"
	readonly limit: number
	readonly page?: string
}

interface HistoryPage {
	readonly data: ReadonlyArray<SavedOutputs>
	readonly next_page: string | null
}

export interface CodingDriver {
	readonly upload: (
		filename: string,
		bytes: Uint8Array<ArrayBuffer>,
	) => Promise<{ readonly id: string }>
	readonly create: (
		resources: NonNullable<(typeof CreateSessionBody.Encoded)["resources"]>,
	) => Promise<{ readonly id: string }>
	readonly send: (sessionId: string, text: string) => Promise<void>
	readonly outputs: (sessionId: string) => Promise<SavedOutputs>
	readonly history: (sessionId: string, query: HistoryQuery) => Promise<HistoryPage>
	readonly download: (fileId: string) => Promise<Uint8Array>
	readonly remove: (fileId: string) => Promise<void>
	readonly archive: (sessionId: string) => Promise<void>
}

export const codingJourney = async (options: {
	readonly baseUrl: string
	readonly agentId: string
	readonly environmentId: string
	readonly model: FakeOpenAIResponsesServer
	readonly signal?: AbortSignal
	readonly progress?: (phase: string) => void
	readonly driver?: CodingDriver
	/** Works on the session after its last turn, before it is archived. */
	readonly beforeArchive?: (sessionId: string) => Promise<void>
}) => {
	const progress = (phase: string) => {
		options.signal?.throwIfAborted()
		options.progress?.(phase)
	}
	const helpers = piSessionHelpers({
		baseUrl: () => options.baseUrl,
		agentId: () => options.agentId,
		environmentId: () => options.environmentId,
	})
	const {
		apiFetch,
		apiJson,
		createResource,
		uploadFile,
		fileBytes,
		listAllEvents,
		waitForSession,
	} = helpers
	const driver: CodingDriver = options.driver ?? {
		upload: async (filename, bytes) => {
			const response = await uploadFile(`filename=${filename}`, bytes)
			expect(response.status, await response.clone().text()).toBe(201)
			return response.json() as Promise<{ readonly id: string }>
		},
		create: (resources) =>
			createResource<SessionResource>("/v1/sessions", {
				agent: options.agentId,
				environment_id: options.environmentId,
				resources,
			}),
		send: async (id, text) => {
			const response = await apiJson(`/v1/sessions/${id}/events`, {
				method: "POST",
				body: { events: [{ type: "user.message", content: [{ type: "text", text }] }] },
			})
			expect(response.status).toBe(200)
		},
		outputs: async (id) => (await apiJson<SavedOutputs>(`/v1/sessions/${id}/outputs`)).body,
		history: async (id, query) => {
			const search = new URLSearchParams({ ...query, limit: String(query.limit) })
			const page = await apiJson<HistoryPage>(`/v1/sessions/${id}/outputs/history?${search}`)
			expect(page.status).toBe(200)
			return page.body
		},
		download: fileBytes,
		remove: async (id) => {
			const response = await apiFetch(`/v1/files/${id}`, { method: "DELETE" })
			expect(response.status).toBe(200)
			await response.arrayBuffer()
		},
		archive: async (id) => {
			const response = await apiFetch(`/v1/sessions/${id}/archive`, { method: "POST" })
			expect(response.status).toBe(200)
			await response.arrayBuffer()
		},
	}
	const outputsAt = async (id: string, turn: number) => {
		await expect.poll(async () => (await driver.outputs(id)).turn, { timeout: 30_000 }).toBe(turn)
		return driver.outputs(id)
	}
	const replyAfterTurn = async (id: string, text: string, turn: number) => {
		progress(`send turn ${turn}`)
		await driver.send(id, text)
		await waitForSession(
			id,
			(state) => state.status === "idle" && state.turn === turn,
			240_000,
			options.signal,
		)
		await expect
			.poll(
				async () =>
					(await listAllEvents(id)).filter((event) => event.type === "agent.message").length,
				{ timeout: 10_000 },
			)
			.toBe(turn)
		return (
			(await listAllEvents(id)).filter((event) => event.type === "agent.message").at(-1)
				?.content?.[0]?.text ?? ""
		)
	}
	progress("upload source files")
	const sourceFiles = []
	for (const [filename, text] of [
		["sum.mjs", broken],
		["sum.test.mjs", tests],
	] as const) {
		const file = await driver.upload(filename, new TextEncoder().encode(text))
		sourceFiles.push({ ...file, filename, text })
	}
	const sourceChecksums = sourceFiles
		.map(
			({ filename, text }) =>
				`${createHash("sha256").update(text).digest("hex")}  ${workspace}/${filename}`,
		)
		.join("\n")
	progress("create session")
	const session = await driver.create(
		sourceFiles.map((file) => ({
			type: "file",
			file_id: file.id,
			mount_path: `source/${file.filename}`,
		})),
	)
	const initial =
		"Fix the failing sum test. Keep my attached files unchanged and save the working project."
	const continuation =
		"Add a fractional regression test, run the suite again and save the next version."
	const afterDeletion = "Read the original attached source from the machine again."
	const steps = new Map<string, ReadonlyArray<FakeOpenAIAction>>([
		[
			initial,
			[
				tool("read", { path: `${uploads}/sum.mjs` }),
				tool("write", { path: `${uploads}/sum.mjs`, content: fixed }),
				tool("copy_file", { source: `${uploads}/sum.mjs`, path: `${workspace}/sum.mjs` }),
				tool("copy_file", {
					source: `${uploads}/sum.test.mjs`,
					path: `${workspace}/sum.test.mjs`,
				}),
				tool("copy_file", { source: `${uploads}/sum.mjs`, path: `${workspace}/sum.mjs` }),
				tool("bash", {
					command:
						`printf '%s\\n' '${sourceChecksums}' | sha256sum --check && ` +
						`node --test --test-reporter=tap ${workspace}/sum.test.mjs`,
				}),
				tool("write", { path: `${workspace}/sum.mjs`, content: fixed }),
				tool("bash", { command: runTests }),
				tool("bash", { command: capture }),
				tool("save_artifact", { name: "Fixed sum", directory: workspace }),
			],
		],
		[
			continuation,
			[
				tool("write", { path: `${workspace}/sum.test.mjs`, content: moreTests }),
				tool("bash", { command: runTests }),
				tool("bash", { command: capture }),
				tool("save_artifact", { name: "Fixed sum", directory: workspace }),
			],
		],
		[
			afterDeletion,
			[tool("copy_file", { source: `${uploads}/sum.mjs`, path: `${workspace}/recopied.mjs` })],
		],
	])
	options.model.setHandler((request) => {
		options.progress?.(`model request after ${request.toolOutputs.length} tool results`)
		return (
			steps.get(request.lastUserText)?.[request.toolOutputs.length] ?? {
				kind: "reply",
				text: request.toolOutputs.join("\n"),
			}
		)
	})
	const firstReply = await replyAfterTurn(session.id, initial, 1)
	await expect
		.poll(
			async () =>
				(await listAllEvents(session.id)).filter((event) => event.type === "agent.tool_result")
					.length,
			{ timeout: 10_000 },
		)
		.toBe(10)
	const events = await listAllEvents(session.id)
	const results = events.filter((event) => event.type === "agent.tool_result")
	expect(
		results.map(({ is_error }) => is_error),
		JSON.stringify(results),
	).toEqual([false, true, false, false, true, true, false, false, false, false])
	expect(results[0]?.content?.[0]?.text).toContain(broken.trimEnd())
	expect(results[1]?.content?.[0]?.text).toContain(
		`read-only mount at ${FILE_MOUNT_ROOT}: cannot modify`,
	)
	for (const { filename } of sourceFiles) {
		expect(results[5]?.content?.[0]?.text).toContain(`${workspace}/${filename}: OK`)
	}
	expect(results[5]?.content?.[0]?.text).toContain("not ok")
	expect(results[7]?.content?.[0]?.text).toContain("# fail 0")
	for (const file of sourceFiles) {
		expect((await fileBytes(file.id)).toString()).toBe(file.text)
	}
	const artifactId = /art_[0-9a-f]{32}/u.exec(firstReply)?.[0]
	expect(artifactId).toBeDefined()
	const readArtifact = async (version: number, path: string) => {
		const response = await apiFetch(
			`/v1/artifacts/${artifactId}/versions/${version}/content?file=${path}`,
		)
		expect(response.status).toBe(200)
		return response.text()
	}
	expect(await readArtifact(1, "sum.mjs")).toBe(fixed)
	expect(await readArtifact(1, "sum.test.mjs")).toBe(tests)
	progress("read first capture")
	const first = await outputsAt(session.id, 1)
	expect(first.files.map(({ origin }) => origin.path).toSorted()).toEqual([
		"sum.mjs",
		"sum.test.mjs",
		"test-results.txt",
	])
	const independentlyRun = async (files: typeof first.files, expectedTests: string) => {
		const directory = await mkdtemp(join(tmpdir(), "coding-result-"))
		try {
			for (const file of files) {
				progress(`download ${file.origin.path}`)
				const bytes = Buffer.from(await driver.download(file.id))
				if (file.origin.path === "sum.mjs") {
					expect(bytes.toString()).toBe(fixed)
				}
				if (file.origin.path === "sum.test.mjs") {
					expect(bytes.toString()).toBe(expectedTests)
				}
				await writeFile(join(directory, file.origin.path), bytes)
			}
			const result = await execute(
				process.execPath,
				["--test", "--test-reporter=tap", "sum.test.mjs"],
				{
					cwd: directory,
					timeout: 10_000,
				},
			)
			expect(result.stdout).toContain("# fail 0")
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	}
	await independentlyRun(first.files, tests)
	await replyAfterTurn(session.id, continuation, 2)
	await expect
		.poll(
			async () =>
				(await listAllEvents(session.id)).filter((event) => event.type === "agent.tool_result")
					.length,
			{ timeout: 10_000 },
		)
		.toBe(14)
	const allResults = (await listAllEvents(session.id)).filter(
		(event) => event.type === "agent.tool_result",
	)
	expect(allResults.slice(results.length).map(({ is_error }) => is_error)).toEqual([
		false,
		false,
		false,
		false,
	])
	expect(await readArtifact(2, "sum.test.mjs")).toBe(moreTests)
	expect(await readArtifact(1, "sum.test.mjs")).toBe(tests)
	const second = await outputsAt(session.id, 2)
	await independentlyRun(second.files, moreTests)
	progress("read retained history one page at a time")
	const query = { order: "desc", limit: 1 } as const
	const recent = await driver.history(session.id, query)
	expect(recent.data).toMatchObject([{ turn: 2, status: "saved", files: second.files }])
	if (recent.next_page === null) {
		throw new Error("The latest capture did not include a cursor to the first capture")
	}
	const earlierQuery = { ...query, page: recent.next_page }
	const earlier = await driver.history(session.id, earlierQuery)
	expect(earlier.data).toMatchObject([{ turn: 1, status: "saved", files: first.files }])
	expect(earlier.next_page).toBeNull()
	const firstCapture = earlier.data[0]
	const oldTests = firstCapture?.files.find(({ origin }) => origin.path === "sum.test.mjs")
	if (firstCapture === undefined || oldTests === undefined) {
		throw new Error("The first capture is missing its original test file")
	}
	await independentlyRun(firstCapture.files, tests)

	progress("delete only the original test output and reread both pages")
	await driver.remove(oldTests.id)
	expect((await apiFetch(`/v1/files/${oldTests.id}/content`)).status).toBe(404)
	expect(await driver.history(session.id, earlierQuery)).toEqual({
		...earlier,
		data: [{ ...firstCapture, files: firstCapture.files.filter(({ id }) => id !== oldTests.id) }],
	})
	expect(await driver.history(session.id, query)).toEqual(recent)
	progress("read surviving output bytes")
	await independentlyRun(second.files, moreTests)
	for (const file of sourceFiles) {
		expect((await fileBytes(file.id)).toString()).toBe(file.text)
	}
	for (const file of sourceFiles) {
		await driver.remove(file.id)
		expect((await apiFetch(`/v1/files/${file.id}/content`)).status).toBe(404)
	}
	await replyAfterTurn(session.id, afterDeletion, 3)
	await expect
		.poll(
			async () =>
				(await listAllEvents(session.id)).filter((event) => event.type === "agent.tool_result")
					.length,
			{ timeout: 10_000 },
		)
		.toBe(15)
	const refused = (await listAllEvents(session.id))
		.filter((event) => event.type === "agent.tool_result")
		.at(-1)
	expect(refused?.is_error, JSON.stringify(refused)).toBe(true)
	expect(refused?.content?.[0]?.text).not.toContain(broken.trimEnd())
	if (options.beforeArchive !== undefined) {
		progress("work on the idle session")
		await options.beforeArchive(session.id)
	}
	progress("archive session")
	await driver.archive(session.id)
	await expect
		.poll(
			async () => {
				const archived = await apiJson<SessionResource>(`/v1/sessions/${session.id}`)
				return archived.status === 200 ? archived.body.archived_at : null
			},
			{ timeout: 10_000 },
		)
		.toMatch(/^\d{4}-\d{2}-\d{2}T/u)
}
