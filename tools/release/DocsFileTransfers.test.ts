import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { expect, it } from "vitest"

const execute = promisify(execFile)

it("round-trips binary bytes and surfaces errors in the documented File curl example", async () => {
	const guide = await readFile(
		new URL("../../apps/docs/concepts/files.mdx", import.meta.url),
		"utf8",
	)
	const command = guide.split("```sh curl\n")[1]?.split("\n```")[0]
	if (command === undefined) {
		throw new Error("Expected the File guide's curl example.")
	}
	const bytes = Buffer.from([37, 80, 68, 70, 0, 128, 255, 10])
	const uploads: Array<Buffer> = []
	let downloads = 0
	let outcome: "success" | "missing" | "partial" = "success"
	let upload: "success" | "failed" = "success"
	const server = createServer((request, response) => {
		if (request.method === "POST" && request.url === "/v1/files?filename=report.pdf") {
			const chunks: Array<Buffer> = []
			request.on("data", (chunk: Buffer) => chunks.push(chunk))
			request.on("end", () => {
				uploads.push(Buffer.concat(chunks))
				if (upload === "failed") {
					response.writeHead(500).end("Upload failed.")
					return
				}
				response.writeHead(201).end(JSON.stringify({ id: "file_transfer_fixture" }))
			})
			return
		}
		if (request.method !== "GET" || request.url !== "/v1/files/file_transfer_fixture/content") {
			response.writeHead(400).end()
			return
		}
		downloads += 1
		switch (outcome) {
			case "success":
				response.writeHead(200).end(bytes)
				break
			case "missing":
				response.writeHead(404).end("File not found.")
				break
			case "partial":
				response.writeHead(200, { "content-length": bytes.length, connection: "close" })
				response.end(bytes.subarray(0, 3))
				break
		}
	})
	const directory = await mkdtemp(join(tmpdir(), "checkfu-docs-transfer-"))
	try {
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const address = server.address()
		if (address === null || typeof address === "string") {
			throw new Error("Expected a loopback HTTP listener.")
		}
		const source = join(directory, "report.pdf")
		const target = join(directory, "downloaded-report.pdf")
		await writeFile(source, bytes)
		const run = () =>
			execute("/bin/sh", ["-c", command], {
				cwd: directory,
				env: {
					...process.env,
					CHECKFU_BASE_URL: "http://127.0.0.1:" + address.port,
					CHECKFU_API_KEY: "file-guide-fixture-key",
				},
				timeout: 10_000,
			})
		await run()
		expect(await readFile(source)).toEqual(bytes)
		expect(await readFile(target)).toEqual(bytes)

		outcome = "missing"
		await expect(run()).rejects.toMatchObject({ code: 22 })
		outcome = "partial"
		await expect(run()).rejects.toMatchObject({ code: 18 })
		upload = "failed"
		await expect(run()).rejects.toBeTruthy()
		expect(downloads).toBe(3)
		expect(uploads).toEqual(Array.from({ length: 4 }, () => bytes))
	} finally {
		server.closeAllConnections()
		server.close()
		await rm(directory, { recursive: true, force: true })
	}
}, 60_000)

it.each([
	["concepts/files.mdx", "```sh CLI\n"],
	["reference/cli.mdx", "## Files\n\n```sh\n"],
])("uses the uploaded file ID in the documented CLI commands in %s", async (path, start) => {
	const guide = await readFile(new URL("../../apps/docs/" + path, import.meta.url), "utf8")
	const command = guide.split(start)[1]?.split("\n```")[0]
	if (command === undefined) {
		throw new Error("Expected a File round trip in " + path)
	}
	const directory = await mkdtemp(join(tmpdir(), "checkfu-docs-cli-transfer-"))
	try {
		const bytes = Buffer.from([37, 80, 68, 70, 0, 128, 255, 10])
		await writeFile(join(directory, "report.pdf"), bytes)
		await writeFile(
			join(directory, "checkfu"),
			[
				"#!/bin/sh",
				"set -eu",
				'test "$#" -eq 6',
				'case "$1" in',
				"  --transform)",
				'    test "$2" = id && test "$3" = -r && test "$4" = files && test "$5" = upload && test "$6" = ./report.pdf || exit 1',
				String.raw`    printf "file_transfer_fixture\n" ;;`,
				"  files)",
				'    test "$2" = download && test "$3" = --file-id && test "$4" = file_transfer_fixture && test "$5" = -o && test "$6" = ./downloaded-report.pdf || exit 1',
				"    cp ./report.pdf ./downloaded-report.pdf ;;",
				String.raw`  *) printf "Unexpected CLI options: %s\n" "$*" >&2; exit 1 ;;`,
				"esac",
			].join("\n"),
			{ mode: 0o755 },
		)
		await execute("/bin/sh", ["-c", command], {
			cwd: directory,
			env: { ...process.env, PATH: directory + ":" + process.env.PATH },
			timeout: 10_000,
		})
		expect(await readFile(join(directory, "downloaded-report.pdf"))).toEqual(bytes)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})
