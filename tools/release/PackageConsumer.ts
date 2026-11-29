import { execFile, execFileSync } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { dirname, join } from "node:path"
import { writeFile } from "node:fs/promises"
import { promisify } from "node:util"
import * as Schema from "effect/Schema"
import { integrationExamples } from "../../apps/app/src/integration-examples.ts"
import * as Effect from "effect/Effect"
import { makeTestServer, TEST_API_KEY } from "../../apps/mcp/test/helpers/McpHarness.ts"

export const consumerNode = process.env["CHECKFU_TEST_NODE"] ?? process.execPath
export const consumerEnv = (extra: Readonly<Record<string, string>> = {}) => ({
	...Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) =>
				!key.startsWith("CHECKFU_") && !["NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS"].includes(key),
		),
	),
	PATH: [dirname(consumerNode), "/usr/bin", "/bin"].join(process.platform === "win32" ? ";" : ":"),
	...extra,
})

export const installTarballs = (directory: string, tarballs: ReadonlyArray<string>) =>
	execFileSync(
		"npm",
		["install", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", ...tarballs],
		{ cwd: directory, stdio: "pipe", timeout: 60_000, killSignal: "SIGKILL" },
	)

export const withTestApi = (
	use: (url: string) => Promise<void>,
	forward?: (
		request: Request,
		apiFetch: (request: Request) => Promise<Response>,
	) => Promise<Response>,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const api = yield* makeTestServer
			const listener = createServer((request, response) => {
				const abort = new AbortController()
				response.on("close", () => abort.abort())
				const dispatch = async () => {
					const chunks: Array<Buffer> = []
					for await (const chunk of request) {
						const value: unknown = chunk
						if (typeof value !== "string" && !Schema.is(Schema.Uint8Array)(value)) {
							throw new Error("The HTTP request contains an unsupported chunk")
						}
						chunks.push(Buffer.from(value))
					}
					const headers = new Headers()
					for (const [key, value] of Object.entries(request.headers)) {
						if (value !== undefined) {
							headers.set(key, Array.isArray(value) ? value.join(", ") : value)
						}
					}
					const forwarded = new Request(`http://127.0.0.1${request.url}`, {
						method: request.method ?? "GET",
						headers,
						signal: abort.signal,
						...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
					})
					const result = await (forward === undefined
						? api.apiFetch(forwarded)
						: forward(forwarded, api.apiFetch))
					response.writeHead(result.status, Object.fromEntries(result.headers))
					response.flushHeaders()
					const reader = result.body?.getReader()
					if (reader !== undefined) {
						for (;;) {
							const next = await reader.read()
							if (next.done) {
								break
							}
							response.write(next.value)
						}
					}
					response.end()
				}
				void dispatch().catch((error: unknown) =>
					response.destroy(error instanceof Error ? error : new Error(String(error))),
				)
			})
			yield* Effect.promise(async () => {
				listener.listen(0, "127.0.0.1")
				await once(listener, "listening")
			})
			yield* Effect.addFinalizer(() =>
				Effect.promise(async () => {
					listener.closeAllConnections()
					await new Promise<void>((resolve, reject) => {
						listener.close((error) => {
							if (error) {
								reject(error)
							} else {
								resolve()
							}
						})
					})
				}),
			)
			const address = listener.address()
			if (address === null || typeof address === "string") {
				throw new Error("No HTTP listener")
			}
			const url = `http://127.0.0.1:${address.port}`
			yield* Effect.promise(() => use(url))
		}).pipe(Effect.scoped),
	)

const execute = promisify(execFile)
const decodeResourceId = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
)
export const runIntegrationExamples = async (
	directory: string,
	input: Parameters<typeof integrationExamples>[0],
) => {
	const examples = integrationExamples(input)
	const script = join(directory, "start.mjs")
	await writeFile(script, examples.TypeScript)
	const options = {
		cwd: directory,
		env: consumerEnv({
			CHECKFU_API_KEY: TEST_API_KEY,
			CHECKFU_CONFIG_DIR: join(directory, "example-config"),
			PATH: [
				join(directory, "node_modules", ".bin"),
				dirname(consumerNode),
				"/usr/bin",
				"/bin",
			].join(":"),
		}),
		timeout: 20_000,
	}
	const sdk = await execute(consumerNode, [script], options)
	const ids = [sdk.stdout.trim()]
	for (const language of ["HTTP", "CLI"] as const) {
		const child = execute("/bin/sh", [], options)
		child.child.stdin?.end(examples[language])
		ids.push(decodeResourceId((await child).stdout).id)
	}
	return ids
}
