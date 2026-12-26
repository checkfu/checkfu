import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import * as Effect from "effect/Effect"
import { it, expect } from "vitest"
import {
	extractLastUserText,
	makeAssistantReply,
	TEST_API_KEY as PI_API_KEY,
} from "../../apps/api/test/helpers/ApiHarness.ts"
import { makePiTestServer } from "../../apps/api/test/helpers/PiTestServer.ts"
import { TEST_API_KEY } from "../../apps/mcp/test/helpers/McpHarness.ts"
import { withTestApi } from "./TestApi.ts"

const python = process.env["CHECKFU_TEST_PYTHON"]
const runPython = (url: string, source: string, key = TEST_API_KEY) => {
	if (!python) {
		throw new Error("Missing CHECKFU_TEST_PYTHON")
	}
	return promisify(execFile)(python, ["-I", "-c", source], {
		timeout: 25_000,
		env: { CHECKFU_BASE_URL: url, CHECKFU_API_KEY: key },
	})
}

it.runIf(python)(
	"runs the installed Python quickstart against the local API",
	{ timeout: 60_000 },
	async () => {
		const docs = await readFile(
			join(import.meta.dirname, "../../apps/docs/reference/python-sdk.mdx"),
			"utf8",
		)
		const scripts = Array.from(docs.matchAll(/```python\n([\s\S]+?)```/gu), (match) => match[1])
		const [sync, asyncExample] = scripts
		if (!sync || !asyncExample) {
			throw new Error("Missing Python quickstart")
		}
		await withTestApi(async (url) => {
			const run = (source: string) => runPython(url, source)
			const result = await run(
				sync +
					`
import asyncio
from contextlib import aclosing
from checkfu import AsyncCheckfu, NotFoundError

async def replay():
    async with AsyncCheckfu() as api:
        async with aclosing(api.sessions.events.stream(session["id"])) as history:
            async for item in history:
                if item["type"] == "session.status_idle":
                    break
            else:
                raise AssertionError("Missing idle event")
        try:
            await api.agents.retrieve("agent_missing")
        except NotFoundError as error:
            assert error.status == 404
        else:
            raise AssertionError("Missing typed error")

asyncio.run(replay())
`,
			)
			expect(result.stdout).toContain("user.message")
			expect(result.stdout).toContain("session.status_idle")
			expect((await run(asyncExample)).stdout).toContain("Reviewer")
			await run(`
import asyncio
import base64
import tempfile
from checkfu import AsyncCheckfu, Checkfu

content = bytes(range(256)) * 40_000

with Checkfu() as api:
    saved = api.files.upload(content, filename="bytes.bin", content_type="application/octet-stream")
    assert saved["size"] == len(content)
    assert api.files.download(saved["id"]) == content
    with tempfile.TemporaryFile() as opened:
        opened.write(b"skipped" + content)
        opened.seek(len(b"skipped"))
        assert api.files.upload(opened, filename="opened.bin")["sha256"] == saved["sha256"]
    made = api.artifacts.create(body={
        "name": "Bytes",
        "files": [{"path": "bytes.bin", "content": base64.b64encode(content[:999]).decode(), "encoding": "base64"}],
    })
    file = {"file": "bytes.bin"}
    assert api.artifacts.versions.download(made["id"], made["version"], params=file) == content[:999]
    for number in range(3):
        made_agent = api.agents.create(body={"name": f"Paged {number}", "model": "gpt-4o-mini"})
    session = api.sessions.create(body={"agent": made_agent["id"]})
    for prompt in ("First", "Second"):
        answered = api.run_with_local_tools(session["id"], prompt, {})
        assert (answered.text, answered.stop_reason) == (f"Echo: {prompt}", "end_turn"), answered
    listed = [agent["id"] for agent in api.pages(api.agents.list, params={"limit": 1})]
    assert len(listed) == len(set(listed)) >= 3

async def same():
    async with AsyncCheckfu() as api:
        small = await api.files.upload(b"hi", filename="hi.txt")
        empty = await api.files.upload(b"", filename="empty.csv")
        assert (empty["size"], empty["content_type"]) == (0, "text/csv"), empty
        assert await api.files.download(empty["id"]) == b""
        assert await api.files.download(small["id"]) == b"hi"
        assert (await api.run_with_local_tools(session["id"], "Third", {})).text == "Echo: Third"
        assert [agent["id"] async for agent in api.pages(api.agents.list, params={"limit": 1})] == listed

asyncio.run(same())
`)
			await run(`
import asyncio
import os
from contextlib import aclosing
from checkfu import Checkfu, AsyncCheckfu, NotFoundError

with Checkfu() as default:
    workspace = default.workspaces.create(body={"name": "Python"})["id"]

os.environ["CHECKFU_WORKSPACE"] = workspace
${sync}

async def verify_workspace():
    async with AsyncCheckfu() as selected:
        assert (await selected.agents.retrieve(agent["id"]))["id"] == agent["id"]
        async with aclosing(selected.sessions.events.stream(session["id"])) as history:
            assert (await anext(history))["type"]
    async with AsyncCheckfu(workspace="ws_default") as other:
        try:
            await other.agents.retrieve(agent["id"])
        except NotFoundError:
            pass
        else:
            raise AssertionError("Agent leaked into default workspace")

del os.environ["CHECKFU_WORKSPACE"]
with Checkfu(workspace=workspace) as explicit:
    assert explicit.agents.retrieve(agent["id"])["id"] == agent["id"]
os.environ["CHECKFU_WORKSPACE"] = workspace
asyncio.run(verify_workspace())
`)
		})
	},
)

it.runIf(python)(
	"answers an agent's custom tool calls with Python functions",
	{ timeout: 60_000 },
	async () => {
		const calls = {
			Add: [
				{ type: "toolCall" as const, id: "add", name: "add", arguments: { a: 1, b: 2 } },
				{ type: "toolCall" as const, id: "order", name: "find_order", arguments: { id: "o_1" } },
			],
			Again: [{ type: "toolCall" as const, id: "again", name: "add", arguments: { a: 3, b: 4 } }],
		}
		await withTestApi(
			async (url) => {
				await runPython(
					url,
					`
import asyncio
from checkfu import AsyncCheckfu, Checkfu

def tool(name, *fields):
    schema = {"type": "object", "properties": {field: {} for field in fields}, "required": [*fields]}
    return {"type": "custom", "name": name, "description": name, "input_schema": schema}

def add(value):
    return value["a"] + value["b"]

async def add_later(value):
    await asyncio.sleep(0)
    return add(value)

def find_order(value):
    raise LookupError(f"No order {value['id']}")

def outcomes(result):
    return [(run.name, run.is_error, run.output) for run in result.tool_runs]

with Checkfu() as api:
    agent = api.agents.create(body={
        "name": "Clerk", "model": "gpt-4o-mini", "tools": [tool("add", "a", "b"), tool("find_order", "id")],
    })
    session = api.sessions.create(body={"agent": agent["id"]})
    first = api.run_with_local_tools(session["id"], "Add", {"add": add, "find_order": find_order})
    assert (first.text, first.stop_reason) == ("Got 3 and error: No order o_1", "end_turn"), first
    assert sorted(outcomes(first)) == [("add", False, "3"), ("find_order", True, "No order o_1")], first

async def later():
    async with AsyncCheckfu() as api:
        second = await api.run_with_local_tools(session["id"], "Again", {"add": add_later})
        assert (second.text, second.stop_reason) == ("Got 7", "end_turn"), second
        assert outcomes(second) == [("add", False, "7")], second

asyncio.run(later())
`,
					PI_API_KEY,
				)
			},
			undefined,
			makePiTestServer(async (model, context) => {
				const prompt = context.messages.findLastIndex(({ role }) => role === "user")
				const results = context.messages
					.slice(prompt)
					.flatMap((message) =>
						message.role === "toolResult"
							? message.content.flatMap((part) =>
									part.type === "text" ? `${message.isError ? "error: " : ""}${part.text}` : [],
								)
							: [],
					)
				const reply = makeAssistantReply(model, null, `Got ${results.join(" and ")}`, 1, 1)
				return results.length > 0
					? reply
					: {
							...reply,
							content: extractLastUserText(context) === "Add" ? calls.Add : calls.Again,
							stopReason: "toolUse" as const,
						}
			}),
		)
	},
)

it.runIf(python)(
	"runs the documented approval, schedule, file, automation, memory and artifact examples",
	{ timeout: 60_000 },
	async () => {
		const docs = await readFile(
			join(import.meta.dirname, "../../apps/docs/reference/python-sdk.mdx"),
			"utf8",
		)
		const example = (words: string) => {
			const found = Array.from(
				docs.matchAll(/```python\n([\s\S]+?)```/gu),
				(match) => match[1],
			).find((script) => script?.includes(words))
			if (!found) {
				throw new Error(`The Python page has no example with ${words}`)
			}
			return found
		}
		const artifacts = await readFile(
			join(import.meta.dirname, "../../apps/docs/concepts/artifacts.mdx"),
			"utf8",
		)
		const publish = artifacts.match(/```python publish\.py\n([\s\S]+?)```/u)?.[1]
		if (!publish) {
			throw new Error("The artifact page has no Python example")
		}
		await withTestApi(
			async (url) => {
				const { stdout } = await runPython(
					url,
					`
import builtins
import os
import tempfile
from pathlib import Path
from checkfu import ConflictError

asked = []
builtins.input = lambda question: asked.append(question) or "y"
${example("user.tool_confirmation")}
assert len(asked) == 1 and "bash" in asked[0], asked
with Checkfu() as client:
    stream, send = client.sessions.events.stream, client.sessions.events.send
    paused = client.run_with_local_tools(session["id"], "And now?", {})
    assert paused.stop_reason == "requires_action", paused
    [newest] = client.sessions.events.list(session["id"], params={"limit": 1, "order": "desc"})["data"]
    answer = {"type": "user.tool_confirmation", "tool_use_id": paused.pending_ids[0], "result": "allow"}
    send(session["id"], body={"events": [answer]})
    with closing(stream(session["id"], params={"after": newest["seq"]})) as events:
        ended = next(event for event in events if event["type"] == "session.status_idle")
    assert ended["stop_reason"]["type"] == "end_turn", ended
    try:
        send(session["id"], body={"events": [answer]})
    except ConflictError:
        pass
    else:
        raise AssertionError("A second answer was taken")
${example("scheduled_for")}
remind(session["id"], "Look again.", timedelta(hours=1))
${example("mount_path")}
with tempfile.TemporaryDirectory() as folder:
    path = os.path.join(folder, "today.csv")
    Path(path).write_text("id\\n1042\\n")
    given = session_with_file(agent["id"], path)
assert [item["mount_path"] for item in given["resources"]] == ["/mnt/session/uploads/orders.csv"], given
with Checkfu() as client:
    [waiting] = client.pages(client.sessions.inputs.list, session["id"])
    assert waiting["content"] == [{"type": "text", "text": "Look again."}], waiting
    client.sessions.inputs.cancel(session["id"], waiting["id"])
    assert list(client.pages(client.sessions.inputs.list, session["id"])) == []
${example("run_with_input")}
assert (run["status"], run["result"]) == ("succeeded", "Weekly inventory"), run
with Checkfu() as client:
    plain = client.agents.create(body={"name": "Reporter", "model": "openai/gpt-6-luna"})
    report = client.automations.create(body={
        "name": "Report",
        "agent": plain["id"],
        "environment_id": client.environments.create(body={"name": "reports"})["id"],
        "initial_events": [{"type": "user.message", "content": [{"type": "text", "text": "Report."}]}],
    })
    begun = finished(client, client.automations.run(report["id"])["id"])
    assert begun["status"] == "started" and client.sessions.retrieve(begun["session_id"])["id"], begun
${example("memory_stores")}
with Checkfu() as client:
    saved = client.memory_stores.memories.retrieve(store["id"], memory["id"])
    assert saved["content"] == "Prefers short answers.\\nTimezone: Europe/London\\n", saved
${publish}
assert (updated["version"], page) == (2, b'<link rel="stylesheet" href="style.css"><h1>Degraded</h1>'), page
with Checkfu() as client:
    style_file = {"file": "style.css"}
    assert client.artifacts.versions.download(artifact["id"], 2, params=style_file).startswith(b"h1 {")
`,
					PI_API_KEY,
				)
				expect(stdout).toContain("The command ran: orders.csv")
			},
			undefined,
			makePiTestServer(
				async (model, context) => {
					const last = context.messages.at(-1)
					if (last?.role === "toolResult") {
						const output = last.content
							.map((part) => (part.type === "text" ? part.text : ""))
							.join("")
						return makeAssistantReply(model, null, `The command ran: ${output}`, 1, 1)
					}
					return {
						...makeAssistantReply(model, null, "", 1, 1),
						content: [
							{
								type: "toolCall" as const,
								id: "list",
								name: "bash",
								arguments: { command: "ls /workspace" },
							},
						],
						stopReason: "toolUse" as const,
					}
				},
				{
					builtinTools: {
						name: "workspace",
						tools: [
							{
								name: "bash",
								description: "The built-in bash tool.",
								parameters: { type: "object", properties: { command: { type: "string" } } },
								execute: () => Promise.resolve({ output: [{ type: "text", text: "orders.csv" }] }),
							},
						],
					},
				},
			),
		)
	},
)

it.runIf(python)(
	"waits for a turn's outputs and deletes a customer's data, as the guide shows",
	{ timeout: 60_000 },
	async () => {
		const docs = await readFile(
			join(import.meta.dirname, "../../apps/docs/reference/python-sdk.mdx"),
			"utf8",
		)
		const example = docs.match(/```python\n((?:(?!```)[\s\S])*def output_files[\s\S]+?)```/u)?.[1]
		if (!example) {
			throw new Error("The Python page has no example with output_files")
		}
		const erase = docs.match(/```python\n((?:(?!```)[\s\S])*def delete_customer[\s\S]+?)```/u)?.[1]
		if (!erase) {
			throw new Error("The Python page has no example with delete_customer")
		}
		let filesOf: ((sessionId: string) => Map<string, string>) | undefined
		let link: Effect.Success<ReturnType<typeof makePiTestServer>>["makeSubagent"] | undefined
		let slowSaves: (() => void) | undefined
		let offline: string | undefined
		const deletedWhileStopping: Array<string> = []
		let early: Response | undefined
		let runs = 0
		await withTestApi(
			async (url) => {
				await runPython(
					url,
					`${example}
with Checkfu() as client:
    agent = client.agents.create(body={"name": "Reporter", "model": "gpt-4o-mini"})
    session = client.sessions.create(body={"agent": agent["id"]})
    def turn():
        return client.sessions.runs.create(session["id"], body={"prompt": "Report", "wait": True})["turn"]
    first = turn()
    assert download_outputs(session["id"], first) == {"report.csv": b"run 1"}
    second = turn()
    assert download_outputs(session["id"], second) == {"report.csv": b"run 2"}
    try:
        output_files(client, session["id"], first)
    except RuntimeError as error:
        assert "Turn 2" in str(error), error
    else:
        raise AssertionError("Took a later turn's files")
    try:
        output_files(client, session["id"], second + 1, seconds=0.1)
    except TimeoutError:
        pass
    else:
        raise AssertionError("Took an earlier turn's files")

${erase}
with Checkfu() as client:
    def made(metadata):
        session = client.sessions.create(body={"agent": agent["id"], "metadata": metadata})["id"]
        turn = client.sessions.runs.create(session, body={"prompt": "Report", "wait": True})["turn"]
        [saved] = output_files(client, session, turn)
        return session, saved["id"]
    parent, report = made({"customer": "c_1"})
    child, childs_report = made({})
    client._http.post(f"/test/subagents/{parent}/{child}").raise_for_status()
    fork = client.sessions.fork(parent, body={})["id"]
    client.sessions.archive(fork)
    other, others_report = made({"customer": "c_2"})
    upload = client.files.upload(b"in", filename="in.txt")["id"]
    for _ in range(2):
        delete_customer("c_1", [upload])
    sessions = client.pages(client.sessions.list, params={"include_archived": True})
    assert {item["id"] for item in sessions} == {session["id"], other}
    client._http.post("/test/slow").raise_for_status()
    late = client.sessions.create(body={"agent": agent["id"], "metadata": {"customer": "c_3"}})["id"]
    client.sessions.runs.create(late, body={"prompt": "Report", "wait": True})
    offline = client.sessions.create(body={"agent": agent["id"], "metadata": {"customer": "c_3"}})["id"]
    client._http.post(f"/test/offline/{offline}").raise_for_status()
    archive_and_wait.__defaults__ = (5,)
    delete_customer("c_3", [])
    assert client._http.post("/test/deleted-while-stopping").json() == [offline]
    assert client.files.list(params={"session_id": late})["data"] == []
    assert list(client.pages(client.sessions.list, params={"metadata": "customer=c_3", "include_archived": True})) == []
    files = {item["id"] for item in client.pages(client.files.list)}
    assert others_report in files and not files & {report, childs_report, upload}, files
`,
					PI_API_KEY,
				)
			},
			async (request, apiFetch) => {
				const { pathname } = new URL(request.url)
				const [, parent, child] = /^\/test\/subagents\/([^/]+)\/([^/]+)$/u.exec(pathname) ?? []
				if (parent !== undefined && child !== undefined) {
					await link?.(parent, child)
					return new Response()
				}
				if (pathname === "/test/slow") {
					slowSaves?.()
					return new Response()
				}
				if (pathname.startsWith("/test/offline/")) {
					offline = pathname.slice("/test/offline/".length)
					return new Response()
				}
				if (pathname === "/test/deleted-while-stopping") {
					return Response.json(deletedWhileStopping)
				}
				if (request.method === "DELETE" && pathname.startsWith("/v1/sessions/")) {
					const read = await apiFetch(new Request(request.url, { headers: request.headers }))
					if ((await read.text()).includes('"stopping":true')) {
						deletedWhileStopping.push(pathname.slice("/v1/sessions/".length))
					}
				}
				const [, id, call] = /^\/v1\/sessions\/([^/]+)\/(runs|outputs)$/u.exec(pathname) ?? []
				if (id !== undefined && call === "runs") {
					// The first read after a turn gets the answer from before it, as when the save is slow.
					const outputs = new URL(`/v1/sessions/${id}/outputs`, request.url)
					early = await apiFetch(new Request(outputs, { headers: request.headers }))
					runs += 1
					filesOf?.(id).set("/mnt/session/outputs/report.csv", `run ${runs}`)
				}
				if (call === "outputs" && early !== undefined) {
					const answer = early
					early = undefined
					return answer
				}
				return apiFetch(request)
			},
			Effect.tap(
				makePiTestServer(async (model) => makeAssistantReply(model, null, "Done", 1, 1)),
				({ fileStore, makeSubagent, setBeforeDiscard, workspaceFiles }) =>
					Effect.sync(() => {
						filesOf = workspaceFiles
						link = makeSubagent
						setBeforeDiscard((id) =>
							id === offline
								? Promise.reject(new Error("No runner is polling."))
								: Promise.resolve(),
						)
						slowSaves = () => fileStore.setBeforeStore(Effect.sleep("3 seconds"))
					}),
			),
		)
	},
)
