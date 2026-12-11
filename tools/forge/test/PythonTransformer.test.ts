import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { parse } from "@cloudflare/forge"
import { describe, expect, it } from "vitest"
import { generatePythonSdkFiles } from "../src/PythonTransformer.ts"

describe("Forge Python SDK Transformer", () => {
	it("generates a zero-dependency Python SDK from openapi.json that compiles and executes live HTTP calls", () => {
		const openApiJson = readFileSync(resolve(import.meta.dirname, "../../../openapi.json"), "utf8")
		const forge = parse(openApiJson)
		const files = generatePythonSdkFiles(forge)
		expect(files.map((f) => f.path)).toEqual(["__init__.py", "routes.py", "client.py"])

		const scratch = mkdtempSync(join(tmpdir(), "checkfu-py-sdk-"))
		try {
			const pkgDir = join(scratch, "checkfu")
			mkdirSync(pkgDir, { recursive: true })
			for (const file of files) {
				writeFileSync(join(pkgDir, file.path), file.content, "utf8")
			}

			// Smoke-test compiling + importing + making a real HTTP request to a local mock API server.
			const smokeScript = [
				"import json, threading, http.server",
				"from checkfu import Checkfu, ROUTES",
				"assert len(ROUTES) > 20, len(ROUTES)",
				"seen = []",
				"class Handler(http.server.BaseHTTPRequestHandler):",
				"    def log_message(self, *args): pass",
				"    def do_POST(self):",
				"        length = int(self.headers.get('Content-Length', '0'))",
				"        body = json.loads(self.rfile.read(length)) if length else None",
				"        seen.append((self.command, self.path, self.headers.get('Authorization'), body))",
				"        self.send_response(200)",
				"        self.send_header('Content-Type', 'application/json')",
				"        self.end_headers()",
				"        self.wfile.write(json.dumps({'id': 'sess_py_1', 'status': 'idle'}).encode())",
				"server = http.server.HTTPServer(('127.0.0.1', 0), Handler)",
				"t = threading.Thread(target=server.serve_forever, daemon=True)",
				"t.start()",
				"port = server.server_address[1]",
				"client = Checkfu(api_key='cfk_ws_test.secret1234567890', base_url=f'http://127.0.0.1:{port}')",
				"res = client.run('Hello from Python', agent='agnt_1')",
				"server.shutdown()",
				"assert res['session']['id'] == 'sess_py_1'",
				"assert len(seen) == 2",
				"assert seen[0][0] == 'POST' and seen[0][1] == '/v1/sessions'",
				"assert seen[0][2] == 'Bearer cfk_ws_test.secret1234567890'",
				"assert seen[1][1] == '/v1/sessions/sess_py_1/events'",
				"print('PYTHON_SDK_OK', len(ROUTES))",
			].join("\n")

			const out = execFileSync("python3", ["-c", smokeScript], {
				env: { ...process.env, PYTHONPATH: scratch },
				encoding: "utf8",
			})
			expect(out).toContain("PYTHON_SDK_OK")
		} finally {
			rmSync(scratch, { recursive: true, force: true })
		}
	})
})
