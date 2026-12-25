import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { it, expect } from "vitest"
import { TEST_API_KEY } from "../../apps/mcp/test/helpers/McpHarness.ts"
import { withTestApi } from "./TestApi.ts"

const python = process.env["CHECKFU_TEST_PYTHON"]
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
		if (!sync || !asyncExample || !python) {
			throw new Error("Missing Python quickstart")
		}
		await withTestApi(async (url) => {
			const run = (source: string) =>
				promisify(execFile)(python, ["-I", "-c", source], {
					timeout: 25_000,
					env: { CHECKFU_BASE_URL: url, CHECKFU_API_KEY: TEST_API_KEY },
				})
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
from checkfu import AsyncCheckfu, Checkfu

content = bytes(range(256)) * 40_000

with Checkfu() as api:
    saved = api.files.upload(content, filename="bytes.bin", content_type="application/octet-stream")
    assert saved["size"] == len(content)
    assert api.files.download(saved["id"]) == content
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
