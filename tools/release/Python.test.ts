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
		})
	},
)
