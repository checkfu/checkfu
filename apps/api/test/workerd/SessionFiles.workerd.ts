import { captureIds, saved } from "../helpers/SessionFiles.ts"
import * as Effect from "effect/Effect"
import {
	MAX_TOOL_ARTIFACT_FILES,
	MAX_TOOL_ARTIFACT_FILE_BYTES,
} from "../../src/Workspace/SessionArtifactTool.ts"
import type { ArtifactResource } from "@checkfu/sdk/Api"
import { afterAll, beforeAll, expect, it } from "vitest"
import type { FakeOpenAIAction } from "./FakeOpenAIResponsesServer.ts"
import {
	PI_WORKER_STARTUP_TIMEOUT_MS,
	piSessionHelpers,
	startPiSessionStack,
} from "./PiSessionStack.ts"

let stack: Awaited<ReturnType<typeof startPiSessionStack>>
beforeAll(async () => {
	stack = await startPiSessionStack({ waitForApply: true })
}, PI_WORKER_STARTUP_TIMEOUT_MS + 60_000)
afterAll(async () => {
	if (stack) {
		try {
			await stack.worker.stop()
		} finally {
			await Promise.all([stack.fakeGitHub.close(), stack.fakeOpenAI.close()])
		}
	}
}, 60_000)

const {
	apiFetch,
	apiJson,
	createResource,
	createSession,
	replyAfterTurn,
	outputsAt,
	fileBytes,
	uploadFile,
} = piSessionHelpers({
	baseUrl: () => stack.worker.baseUrl,
	agentId: () => stack.agentId,
	environmentId: () => stack.environmentId,
})
type Tool = Extract<FakeOpenAIAction, { kind: "tool_call" }>
const write = (path: string, content: string): Tool => ({
	kind: "tool_call",
	name: "write",
	arguments: { path, content },
})
const save = (name: string, directory: string, made_from?: string): Tool => ({
	kind: "tool_call",
	name: "save_artifact",
	arguments: { name, directory, ...(made_from === undefined ? {} : { made_from }) },
})
const run = async (id: string, turn: number, prompt: string, tools: ReadonlyArray<Tool>) => {
	stack.fakeOpenAI.setHandler(
		({ toolOutputs }) =>
			tools[toolOutputs.length] ?? { kind: "reply", text: toolOutputs.at(-1) ?? "Done." },
	)
	return replyAfterTurn(id, prompt, turn)
}

const OUTPUTS = "/mnt/session/outputs"
const outputTurn = async (id: string, turn: number, tools: ReadonlyArray<Tool>) => {
	await run(id, turn, `Save the outputs of turn ${turn}.`, tools)
	const recorded = await outputsAt(id, turn)
	expect(recorded.turn).toBe(turn)
	return recorded
}
const attached = (artifact_id: string) => ({ type: "artifact", artifact_id })
const openSession = (
	resources: ReadonlyArray<{ artifact_id: string; mount_path?: string; access?: string }>,
) =>
	createResource("/v1/sessions", {
		agent: stack.agentId,
		environment_id: stack.environmentId,
		resources,
	})

it(
	"answers with no record before a turn replies, and 404 for a session that does not exist",
	{ tags: ["acceptance"], timeout: 60_000 },
	async () => {
		const session = await createSession()
		expect(await outputsAt(session.id, 0)).toEqual({
			type: "session_outputs",
			session_id: session.id,
			turn: 0,
			status: "none",
			reason: null,
			files: [],
			skipped: [],
			recorded_at: null,
		})
		expect((await apiFetch("/v1/sessions/sesn_missing/outputs")).status).toBe(404)
	},
)
it(
	"saves what a turn leaves in the outputs directory as files that say where they came from",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const session = await createSession()
		const report = "# Q3\n\nSales rose 12%.\n"
		const totals = "region,total\nEMEA,4217\n"
		const recorded = await outputTurn(session.id, 1, [
			write(`${OUTPUTS}/report.md`, report),
			write(`${OUTPUTS}/data/totals.csv`, totals),
			write("/workspace/notes.md", "private"),
		])
		expect(recorded).toEqual({
			type: "session_outputs",
			session_id: session.id,
			turn: 1,
			status: "saved",
			reason: null,
			files: [
				saved(session.id, 1, "data/totals.csv", totals, "text/csv"),
				saved(session.id, 1, "report.md", report, "text/markdown"),
			],
			skipped: [],
			recorded_at: expect.any(String) as unknown,
		})
		const [csv, markdown] = recorded.files
		expect((await fileBytes(csv?.id ?? "")).toString()).toBe(totals)
		expect((await fileBytes(markdown?.id ?? "")).toString()).toBe(report)
		expect((await apiJson(`/v1/files/${markdown?.id ?? ""}`)).body).toEqual(markdown)
	},
)
const template = (name: string) =>
	createResource("/v1/artifacts", {
		name,
		files: [{ path: "index.html", content: "<main>Report</main>" }],
	})

it(
	"versions a save from a different attached source even when its files are identical",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const first = await template("template-a")
		const second = await template("template-b")
		const session = await openSession([attached(first.id), attached(second.id)])
		const initial = await run(session.id, 1, "Save using the first template.", [
			write("/workspace/out/content.md", "# Report"),
			save("Report", "/workspace/out", "/mnt/artifacts/template-a"),
		])
		const id = /art_[0-9a-f]{32}/u.exec(initial)?.[0] ?? ""
		expect(initial).toBe(`Saved "Report" as artifact ${id}, version 1, with 2 files.`)
		expect(
			await run(session.id, 2, "Switch to the second template.", [
				save("Report", "/workspace/out", "/mnt/artifacts/template-b"),
			]),
		).toBe(`Saved "Report" as artifact ${id}, version 2, with 2 files.`)
		expect(
			(await apiJson<typeof ArtifactResource.Encoded>(`/v1/artifacts/${id}`)).body.made_from,
		).toEqual({ artifact_id: second.id, version: 1 })
	},
)

const page = async (query: string) =>
	(
		await apiJson<{
			data: ReadonlyArray<{ origin: { type: string; session_id?: string; path?: string } }>
			next_page: string | null
		}>(`/v1/files?${query}`)
	).body

it(
	"lists every file a session saved across turns, apart from uploads and other sessions",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const sessionA = await createSession()
		const sessionB = await createSession()
		for (const turn of [1, 2]) {
			for (const session of [sessionA, sessionB]) {
				await outputTurn(session.id, turn, [write(`${OUTPUTS}/t${turn}.txt`, String(turn))])
			}
		}
		const upload = await uploadFile("filename=upload.txt", new TextEncoder().encode("uploaded"), {
			"content-type": "text/plain",
		})
		expect(upload.status).toBe(201)
		const head = await page(`session_id=${sessionA.id}&limit=1`)
		expect(head.data.map((file) => [file.origin.session_id, file.origin.path])).toEqual([
			[sessionA.id, "t2.txt"],
		])
		expect(head.next_page).not.toBeNull()
		const tail = await page(
			`session_id=${sessionA.id}&limit=1&page=${encodeURIComponent(head.next_page ?? "")}`,
		)
		expect(tail.data.map((file) => [file.origin.session_id, file.origin.path])).toEqual([
			[sessionA.id, "t1.txt"],
		])
		expect(tail.next_page).toBeNull()
		const all = await page(`session_id=${sessionB.id}`)
		expect(all.data.map((file) => file.origin.path)).toEqual(["t2.txt", "t1.txt"])
		expect((await page("limit=10")).data.map((file) => file.origin.type)).toContain("upload")
	},
)

it(
	"keeps an unchanged output's ID and first turn, gives changed bytes a new ID, and gives reverted bytes their old ID back",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const session = await createSession()
		const capture = async (turn: number, a: string) => {
			const recorded = await outputTurn(session.id, turn, [
				write(`${OUTPUTS}/a.txt`, a),
				write(`${OUTPUTS}/b.txt`, "steady"),
			])
			expect(recorded.files.map((file) => file.origin.path)).toEqual(["a.txt", "b.txt"])
			return recorded.files.map((file) => [file.origin.path, file.id, file.origin.turn])
		}
		const first = await capture(1, "one")
		const second = await capture(2, "two")
		const third = await capture(3, "one")
		const [a1, b1] = first
		const [a2, b2] = second
		expect(b2).toEqual(b1)
		expect(a2?.[1]).not.toBe(a1?.[1])
		expect(a2?.[2]).toBe(2)
		expect(third).toEqual(first)
	},
)

const readArtifact = async (id: string) =>
	(await apiJson<typeof ArtifactResource.Encoded>(`/v1/artifacts/${id}`)).body
const read = (path: string): Tool => ({ kind: "tool_call", name: "read", arguments: { path } })

const createSessionResponse = (resources: ReadonlyArray<unknown>) =>
	apiFetch("/v1/sessions", {
		method: "POST",
		body: { agent: stack.agentId, environment_id: stack.environmentId, resources },
	})

const dailyReport = (content: string) =>
	createResource("/v1/artifacts", {
		name: "Daily report",
		files: [{ path: "index.html", content }],
	})

it(
	"mounts two artifacts with the same name at distinct chosen directories",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const today = await dailyReport("Today")
		const yesterday = await dailyReport("Yesterday")
		const session = await openSession([
			{ ...attached(today.id), mount_path: "today" },
			{ ...attached(yesterday.id), mount_path: "yesterday" },
		])
		expect(
			await run(session.id, 1, "Read today's report.", [read("/mnt/artifacts/today/index.html")]),
		).toBe("Today")
		expect(
			await run(session.id, 2, "Read yesterday's report.", [
				read("/mnt/artifacts/yesterday/index.html"),
			]),
		).toBe("Yesterday")
		const collision = await createSessionResponse([attached(today.id), attached(yesterday.id)])
		expect(collision.status).toBe(400)
		expect(await collision.text()).toContain(
			"resources[0], the artifact resource at /mnt/artifacts/daily-report, and resources[1], the artifact resource at /mnt/artifacts/daily-report. Set a different mount_path on one of them.",
		)
		const longest = "🙂".repeat(504)
		expect(
			(await createSessionResponse([{ ...attached(today.id), mount_path: longest }])).status,
		).toBe(201)
		for (const mount_path of ["..", "/absolute", "nested/path", "../escape", `${longest}🙂`]) {
			expect((await createSessionResponse([{ ...attached(today.id), mount_path }])).status).toBe(
				400,
			)
		}
	},
)

it(
	"makes an artifact from a type attached to the session, adding only the directory's content",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const instructions = { path: "README.md", content: "Put the text in content.md." }
		const type = await createResource("/v1/artifacts", {
			name: "document",
			files: [{ path: "index.html", content: "page v1" }, instructions],
		})
		const { id: session } = await openSession([attached(type.id)])
		const mount = "/mnt/artifacts/document"
		const directory = "/workspace/notes"
		const first = await run(session, 1, "Write my notes.", [
			write(`${directory}/content.md`, "# Q3"),
			save("Q3 notes", directory, `${mount}/`),
		])
		const id = /art_[0-9a-f]{32}/u.exec(first)?.[0] ?? ""
		expect(first).toBe(`Saved "Q3 notes" as artifact ${id}, version 1, with 3 files.`)
		const made = await readArtifact(id)
		expect(made.files.map((file) => file.path)).toEqual(["README.md", "content.md", "index.html"])
		expect(made.made_from).toEqual({ artifact_id: type.id, version: 1 })
		const page = async (version: number) =>
			(await apiFetch(`/v1/artifacts/${id}/versions/${version}/content?file=index.html`)).text()
		expect(await page(1)).toBe("page v1")
		expect(await run(session, 2, "Save it again.", [save("Q3 notes", directory, mount)])).toContain(
			"is unchanged",
		)
		const advanced = await apiJson<{ version: number }>(`/v1/artifacts/${type.id}/versions`, {
			method: "POST",
			body: {
				version: 1,
				files: [instructions, { path: "content.md", content: "Added only to the live version." }],
			},
		})
		expect(advanced.body.version).toBe(2)
		expect(
			await run(session, 3, "Revise my notes.", [
				write(`${directory}/content.md`, "# Q3, revised"),
				save("Q3 notes", directory, mount),
			]),
		).toContain("version 2")
		expect(await page(2)).toBe("page v1")
		expect(
			await run(session, 4, "Replace the page.", [
				write("/workspace/clash/index.html", "<h1>mine</h1>"),
				save("Clash", "/workspace/clash", mount),
			]),
		).toContain(`index.html comes from artifact ${type.id} and cannot be replaced`)
		expect(
			await run(session, 5, "Use an unattached template.", [
				save("Other", directory, "/mnt/artifacts/slides"),
			]),
		).toBe(
			"/mnt/artifacts/slides is not an artifact attached to this session. made_from takes the mount path of one, such as /mnt/artifacts/document.",
		)
		expect(
			await run(session, 6, "Use its name alone.", [save("Other", directory, "document")]),
		).toBe(
			"made_from must be the mount path of an attached artifact, for example /mnt/artifacts/document.",
		)
		expect(await run(session, 7, "Save without a template.", [save("Plain", directory)])).toContain(
			"version 1",
		)
		const repeated = await run(session, 8, "Save the plain version again.", [
			save("Plain", directory),
		])
		const plain = /art_[0-9a-f]{32}/u.exec(repeated)?.[0] ?? ""
		expect((await readArtifact(plain)).made_from).toBeNull()
	},
)

const FOLDER = "/mnt/artifacts/notes"
const writable = (id: string) => ({ ...attached(id), mount_path: "notes", access: "read_write" })
const saveTo = (remove: ReadonlyArray<string> = []): Tool => ({
	kind: "tool_call",
	name: "save_artifact",
	arguments: { directory: "/workspace/out", save_to: FOLDER, remove: [...remove] },
})
const createFolder = (files: ReadonlyArray<{ path: string; content: string }>) =>
	createResource("/v1/artifacts", { name: "Notes", files })

it(
	"does not put back an older copy that is still in the session's directory",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const { id } = await createFolder([
			{ path: "a.md", content: "a0" },
			{ path: "b.md", content: "b0" },
			{ path: "c.md", content: "c0" },
		])
		const mine = await openSession([writable(id)])
		const theirs = await openSession([writable(id)])
		await run(mine.id, 1, "Create my copies.", [
			write("/workspace/out/a.md", "a1"),
			write("/workspace/out/b.md", "b0"),
			write("/workspace/out/c.md", "c0"),
		])
		expect(
			await run(theirs.id, 1, "Update b and delete c.", [
				write("/workspace/out/b.md", "b2"),
				saveTo(["c.md"]),
			]),
		).toContain("version 2")
		expect(await run(mine.id, 2, "Save my changes.", [saveTo()])).toContain("version 3")
		const second = await run(mine.id, 3, "Change a again.", [
			write("/workspace/out/a.md", "a2"),
			saveTo(),
		])
		expect(second).toContain("version 4, with 2 files.")
		expect(second).toContain("its change was kept: b.md, c.md.")
		expect(await run(mine.id, 4, "Check a.", [read(`${FOLDER}/a.md`)])).toBe("a2")
		expect(await run(mine.id, 5, "Check b.", [read(`${FOLDER}/b.md`)])).toBe("b2")
		expect((await readArtifact(id)).files.map(({ path, size }) => [path, size])).toEqual([
			["a.md", 2],
			["b.md", 2],
		])
		const session = await apiJson<{ resources: ReadonlyArray<object> }>(`/v1/sessions/${mine.id}`)
		expect(session.body.resources[0]).not.toHaveProperty("older_copies")
		expect(
			await run(mine.id, 6, "Change b.", [write("/workspace/out/b.md", "b3"), saveTo()]),
		).toContain("version 5")
		expect(
			await run(mine.id, 7, "Revert b.", [write("/workspace/out/b.md", "b0"), saveTo()]),
		).toContain("version 6")
		expect(await run(mine.id, 8, "Check reverted b.", [read(`${FOLDER}/b.md`)])).toBe("b0")
	},
)

it.each([
	{
		label: "an unattached source",
		source: "/mnt/artifacts/unattached",
		path: "note.txt",
		inherited: "index.html",
		result: "unattached",
	},
	{
		label: "an inherited path",
		source: "/mnt/artifacts/template",
		path: "index.html",
		inherited: "index.html",
		result: "inherited",
	},
	{
		label: "a file replacing an inherited folder",
		source: "/mnt/artifacts/template",
		path: "assets",
		inherited: "assets/logo.png",
		result: "folder",
	},
	{
		label: "a folder replacing an inherited file",
		source: "/mnt/artifacts/template",
		path: "assets/logo.png",
		inherited: "assets",
		result: "folder",
	},
	{
		label: "a distinct path",
		source: "/mnt/artifacts/template",
		path: "content.md",
		inherited: "index.html",
		result: "saved",
	},
] as const)(
	"checks Files and Artifacts for a save with $label",
	{ tags: ["acceptance"], timeout: 240_000 },
	async ({ label, source, path, inherited, result }) => {
		const { id: sourceId } = await createResource("/v1/artifacts", {
			name: "template",
			files: [{ path: inherited, content: "Original template." }],
		})
		const session = await openSession([attached(sourceId)])
		const directory = "/workspace/derived"
		const name = "Derived"
		const content = `New file for ${label}.`
		const ids = await Effect.runPromise(captureIds(session.id, name, directory, path, content))
		const fileUrl = `/v1/files/${ids.file}`
		const artifactUrl = `/v1/artifacts/${ids.artifact}`
		expect((await apiFetch(fileUrl)).status).toBe(404)
		expect((await apiFetch(artifactUrl)).status).toBe(404)
		const message = await run(session.id, 1, "Build from a template.", [
			write(`${directory}/${path}`, content),
			save(name, directory, source),
		])
		const file = await apiFetch(fileUrl)
		const artifact = await apiJson<typeof ArtifactResource.Encoded>(artifactUrl)
		if (result === "saved") {
			expect(message).toBe(`Saved "Derived" as artifact ${ids.artifact}, version 1, with 2 files.`)
			expect([file.status, artifact.status]).toEqual([200, 200])
			expect(artifact.body.files.map(({ path }) => path)).toEqual(["content.md", "index.html"])
			expect(artifact.body.made_from).toEqual({ artifact_id: sourceId, version: 1 })
		} else {
			const expected = {
				unattached: `${source} is not an artifact attached to this session. made_from takes the mount path of one, such as /mnt/artifacts/document.`,
				inherited: `index.html comes from artifact ${sourceId} and cannot be replaced. Leave it out, or make the version without made_from.`,
				folder: 'File path "assets" is also a folder of "assets/logo.png"; a path cannot be both.',
			}
			expect(message).toBe(expected[result])
			expect([file.status, artifact.status]).toEqual([404, 404])
		}
	},
)
it.each([
	{ label: "an oversized File", bytes: MAX_TOOL_ARTIFACT_FILE_BYTES + 1, copies: 1 },
	{ label: "an oversized total", bytes: MAX_TOOL_ARTIFACT_FILE_BYTES, copies: 9 },
])(
	"refuses $label in the pinned source before saving new Files",
	{ tags: ["acceptance"], timeout: 240_000 },
	async ({ bytes, copies }) => {
		const upload = await uploadFile("filename=template.bin", new Uint8Array(bytes))
		expect(upload.status).toBe(201)
		const file = (await upload.json()) as { id: string }
		const source = await apiJson<typeof ArtifactResource.Encoded>("/v1/artifacts", {
			method: "POST",
			body: {
				name: "template",
				files: Array.from({ length: copies }, (_, index) => ({
					path: `part-${index}.bin`,
					file_id: file.id,
				})),
			},
		})
		expect(source.status).toBe(201)
		const session = await openSession([attached(source.body.id)])
		const content = "Fresh content."
		const ids = await Effect.runPromise(
			captureIds(session.id, "Derived", "/workspace/derived", "content.md", content),
		)
		expect(
			await run(session.id, 1, "Build on the large template.", [
				write("/workspace/derived/content.md", content),
				save("Derived", "/workspace/derived", "/mnt/artifacts/template"),
			]),
		).toBe("The files exceed the artifact size limits.")
		expect((await apiFetch(`/v1/files/${ids.file}`)).status).toBe(404)
		expect((await apiFetch(`/v1/artifacts/${ids.artifact}`)).status).toBe(404)
	},
)

it(
	"counts files inherited from the attached source toward the artifact tool limit",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const { id } = await createResource("/v1/artifacts", {
			name: "template",
			files: Array.from({ length: MAX_TOOL_ARTIFACT_FILES }, (_, index) => ({
				path: `file-${index}.txt`,
				content: "template",
			})),
		})
		const session = await openSession([attached(id)])
		expect(
			await run(session.id, 1, "Add one more file.", [
				write("/workspace/out/content.md", "# Report"),
				save("Report", "/workspace/out", "/mnt/artifacts/template"),
			]),
		).toBe(
			`Nothing was saved. The artifact would hold ${MAX_TOOL_ARTIFACT_FILES + 1} files, and save_artifact saves at most ${MAX_TOOL_ARTIFACT_FILES}. An artifact with more is saved through the API.`,
		)
		const ids = await Effect.runPromise(
			captureIds(session.id, "Report", "/workspace/out", "content.md", "# Report"),
		)
		expect((await apiFetch(`/v1/files/${ids.file}`)).status).toBe(404)
		expect((await apiFetch(`/v1/artifacts/${ids.artifact}`)).status).toBe(404)
	},
)

it(
	"says how many files a mounted artifact holds when that is more than the tool saves",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const count = MAX_TOOL_ARTIFACT_FILES + 44
		const { id } = await createFolder(
			Array.from({ length: count }, (_, index) => ({ path: `file-${index}.txt`, content: "note" })),
		)
		const session = await openSession([{ ...attached(id), access: "read_write" }])
		expect(
			await run(session.id, 1, "Change one file in the full mount.", [
				write("/workspace/out/file-0.txt", "changed"),
				saveTo(),
			]),
		).toBe(
			`Nothing was saved. The artifact would hold ${count} files, and save_artifact saves at most ${MAX_TOOL_ARTIFACT_FILES}. An artifact with more is saved through the API.`,
		)
		expect((await readArtifact(id)).version).toBe(1)
	},
)
const keyOf = async (name: string, scopes: ReadonlyArray<string>) => {
	const key = await apiJson<{ secret: string }>("/v1/api_keys", {
		method: "POST",
		body: { name, scopes },
	})
	expect(key.status).toBe(201)
	return { authorization: `Bearer ${key.body.secret}` }
}

it(
	"saves only to a mount opened for it, by a caller who may save artifacts",
	{ tags: ["acceptance"], timeout: 240_000 },
	async () => {
		const { id } = await createFolder([{ path: "todo.md", content: "- first" }])
		const reader = await openSession([{ ...attached(id), mount_path: "notes" }])
		expect(
			await run(reader.id, 1, "Change the read-only folder.", [
				write("/workspace/out/todo.md", "- second"),
				saveTo(),
			]),
		).toBe(
			`${FOLDER} is mounted read-only. Save the files as an artifact of this session with name instead. To save to it, it has to be mounted with access read_write in a new session.`,
		)
		expect((await readArtifact(id)).version).toBe(1)
		const opened = { agent: stack.agentId, environment_id: stack.environmentId }
		const pinned = await apiFetch("/v1/sessions", {
			method: "POST",
			body: { ...opened, resources: [{ ...writable(id), version: 1 }] },
		})
		expect(pinned.status).toBe(400)
		expect(await pinned.text()).toContain("Leave out version")
		const writer = await openSession([writable(id)])
		await run(writer.id, 1, "Read the folder.", [read(`${FOLDER}/todo.md`)])
		const scopes = ["sessions:write", "automations:write"]
		const sessionsOnly = await keyOf("sessions only", scopes)
		const savesToo = await keyOf("saves too", [...scopes, "artifacts:write"])
		const automation = {
			name: "Keep notes",
			...opened,
			initial_events: [{ type: "user.message", content: [{ type: "text", text: "Keep notes." }] }],
			resources: [writable(id)],
		}
		for (const [path, body] of [
			["/v1/sessions", { ...opened, resources: [writable(id)] }],
			[`/v1/sessions/${writer.id}/fork`, {}],
			[`/v1/sessions/${writer.id}/replay`, { turn: 1 }],
			["/v1/automations", automation],
		] as const) {
			const send = (headers: Record<string, string>) =>
				apiFetch(path, { method: "POST", headers, body })
			const refused = await send(sessionsOnly)
			expect(refused.status, path).toBe(403)
			expect(await refused.text()).toContain("artifacts:write")
			expect((await send(savesToo)).status, path).not.toBe(403)
		}
	},
)
