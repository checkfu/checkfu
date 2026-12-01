import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { fileURLToPath } from "node:url"

const bridge = fileURLToPath(new URL("../src/antigravity.py", import.meta.url))
const fixture = `
import json
import sys
from types import SimpleNamespace

LocalOpenAIAgentConfig = lambda **options: options

class Text:
    def __init__(self, text):
        self.text = text

class ToolCall:
    pass

types = SimpleNamespace(
    CapabilitiesConfig=lambda **options: options,
    McpStreamableHttpServer=lambda **options: options,
    Text=Text,
    ToolCall=ToolCall,
    StopReason=SimpleNamespace(UNSPECIFIED=0),
)

class Agent:
    def __init__(self, config):
        pass

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass

    async def chat(self, prompt):
        parts = json.loads(prompt)
        response = SimpleNamespace(stop_reason=1)

        async def chunks():
            if isinstance(parts, dict):
                active_reply = sys._getframe(1).f_locals["chunks"]
                yield Text("")
                assert len(active_reply) == 0, "empty text retained before the cap"
                yield Text("a" * 131072)
                for _ in range(parts["suffix"]):
                    yield Text("more")
                assert len(active_reply) == 1, "empty fragments retained after the cap"
                if parts["reset"]:
                    yield ToolCall()
                    yield Text("")
                    assert len(active_reply) == 0, "reply was not reset"
                    yield Text("ok")
            else:
                for part in parts:
                    yield ToolCall() if part is None else Text(part)
            response.stop_reason = 0

        response.chunks = chunks()
        return response
`

await it("keeps Python reply text inside the native stdout byte limit", async () => {
	const root = await mkdtemp(join(tmpdir(), "checkfu-unicode-bridge-"))
	try {
		const sdk = join(root, "google")
		await mkdir(sdk)
		await writeFile(join(sdk, "__init__.py"), "")
		await writeFile(join(sdk, "antigravity.py"), fixture)
		for (const [parts, expected] of [
			...["a", "界", "😀"].map((character) => {
				const part = character.repeat(30_000)
				return [[part, part, part], part.repeat(3)] as const
			}),
			[["before", null, "\u0000".repeat(131_072), "excluded"], "\u0000".repeat(131_072)],
			[["a\\b\n", "\uD800", "after"], "a\\b\n\uD800after"],
			[{ suffix: 2, reset: false }, "a".repeat(131_072)],
			[{ suffix: 20_000, reset: false }, "a".repeat(131_072)],
			[{ suffix: 20_000, reset: true }, "ok"],
		] as const) {
			const body = execFileSync("python3", [bridge], {
				cwd: root,
				env: { ...process.env, PYTHONPATH: root, PYTHONIOENCODING: "ascii" },
				input: JSON.stringify({
					model: "fixture",
					model_url: "http://127.0.0.1/",
					state_directory: root,
					instructions: "",
					prompt: JSON.stringify(parts),
					mcp_url: "http://127.0.0.1/mcp",
					mcp_token: "fixture",
				}),
				maxBuffer: 1024 * 1024,
				timeout: 10_000,
			})
			assert.ok(body.byteLength < 1024 * 1024)
			assert.deepEqual(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)), {
				text: expected,
			})
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
