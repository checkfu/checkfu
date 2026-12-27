import { GitHubRepositoryResource } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import type { JsonSession } from "@checkfu/sdk/client"
import { afterEach, expect, it, vi } from "vitest"
import { createBodyOf } from "../src/automation-draft.ts"
import { SessionResourceInput } from "../src/effect-ui/WorkspaceData.ts"
import { resourceBody } from "../src/session-resources.ts"
import { loadSessionSchedule, readStartingEvents } from "../src/session-schedule.ts"
import { loadSessionWorkspace, readSourceMessage } from "../src/session-workspace-copy.ts"
import { stubApi } from "./native-dom.ts"

afterEach(() => vi.unstubAllGlobals())

it("follows an empty history page to the first user task and preserves its literal blocks", async () => {
	const content = [
		{ type: "text", text: "  Keep literal code.\n" },
		{ type: "text", text: "café\n" },
	]
	const requests = stubApi(({ path }) => ({
		body: new URL(path, "https://dashboard.test").searchParams.has("page")
			? { data: [{ id: "event_first", type: "user.message", content }], next_page: "3" }
			: { data: [], next_page: "2" },
	}))
	expect(await readStartingEvents("sess_source")).toEqual({
		startingEvents: [{ type: "user.message", content }],
		omittedImages: false,
	})
	expect(
		requests.map(({ path }) => {
			const url = new URL(path, "https://dashboard.test")
			return [
				url.pathname,
				url.searchParams.get("order"),
				url.searchParams.get("limit"),
				url.searchParams.getAll("types"),
				url.searchParams.get("page"),
			]
		}),
	).toEqual([
		["/v1/sessions/sess_source/events", "asc", "1", ["user.message"], null],
		["/v1/sessions/sess_source/events", "asc", "1", ["user.message"], "2"],
	])
})

it("refuses a repeated history cursor instead of fetching indefinitely", async () => {
	const requests = stubApi(() => ({ body: { data: [], next_page: "2" } }))
	await expect(readStartingEvents("sess_source")).rejects.toThrow("history cursor repeated")
	expect(requests).toHaveLength(2)
})

it("allows a session with no messages to start an empty task draft", async () => {
	stubApi(() => ({ body: { data: [], next_page: null } }))
	expect(await readStartingEvents("sess_source")).toEqual({
		startingEvents: [],
		omittedImages: false,
	})
})

const sourceSession = (): JsonSession => {
	const at = "2026-12-19T00:00:00.000Z"
	return {
		type: "session",
		id: "sess_18e1aaaaaaaaaaaa80257260c0281255c2a3",
		title: null,
		status: "idle",
		turn: 1,
		agent: {
			type: "agent",
			id: "agent_1",
			version: 2,
			name: "Developer",
			model: { id: "fixture" },
			system: null,
			description: null,
			tools: [],
			mcp_servers: [],
		},
		environment_id: "env_1",
		resources: [],
		mcp_server_credentials: [],
		machine_credentials: [],
		vault_ids: [],
		metadata: {},
		usage: { input_tokens: 0, output_tokens: 0 },
		created_at: at,
		updated_at: at,
		archived_at: null,
	}
}

it.each([false, true])(
	"reports omitted images and never seeds an empty event (with text: %s)",
	async (mixed) => {
		const source = sourceSession()
		const text = { type: "text", text: "Read this chart." }
		const image = { type: "image", file_id: "file_1", media_type: "image/png" }
		const event = { type: "user.message", content: mixed ? [text, image] : [image] }
		stubApi(({ path }) => ({
			body: path.includes("/events") ? { data: [event], next_page: null } : source,
		}))
		const message = mixed ? { type: "user.message", content: [text] } : null
		expect(await readSourceMessage(source.id, new AbortController().signal)).toMatchObject({
			message,
			omittedImages: true,
		})
		const seed = await loadSessionSchedule(source.id)
		expect(seed.omittedImages).toBe(true)
		expect(seed.startingEvents).toEqual(message ? [message] : [])
		expect(seed.draft.message).toBe(mixed ? text.text : "")
	},
)

it("names an untitled session by its short id when scheduling it or reusing its workspace", async () => {
	const untitled = sourceSession()
	stubApi(({ path }) => ({
		body: path.includes("/events") ? { data: [], next_page: null } : untitled,
	}))
	const scheduled = await loadSessionSchedule(untitled.id)
	expect(scheduled.title).toBe("sess_…255c2a3")
	expect(scheduled.draft.name).toBe("Scheduled session")
	const reused = await loadSessionWorkspace(untitled.id, new AbortController().signal)
	expect(reused.title).toBe(scheduled.title)
})

it("copies the history depth and sparse folders into both a session and an automation", async () => {
	const mount = {
		type: "github_repository",
		url: "https://github.com/acme/api",
		checkout: { type: "pull_request", number: 12 },
		access: "read_only",
		depth: 0,
		sparse_paths: ["packages/api", "docs"],
		mount_path: "/workspace/api",
	}
	const resource = Schema.decodeUnknownSync(GitHubRepositoryResource)({ ...mount, id: "sesrsc_1" })
	const source = { ...sourceSession(), resources: [resource] }
	stubApi(({ path }) => ({
		body: path.includes("/events") ? { data: [], next_page: null } : source,
	}))
	const reused = await loadSessionWorkspace(source.id, new AbortController().signal)
	const copies = reused.workspace.resources.map(resourceBody)
	expect(Schema.decodeSync(Schema.Array(SessionResourceInput))(copies)).toEqual([mount])
	const scheduled = await loadSessionSchedule(source.id)
	expect(createBodyOf(scheduled.draft).resources).toEqual([mount])
})
