import { readFile } from "node:fs/promises"
import { stripTypeScriptTypes } from "node:module"
import { Script } from "node:vm"
import { expect, it } from "vitest"

const session = { id: "sess_example" }
const target = { id: "repo_api", type: "github_repository", url: "https://github.com/ACME/API" }
const other = { id: "repo_other", type: "github_repository", url: "https://github.com/other/api" }
const duplicate = { ...target, id: "repo_duplicate", url: "https://github.com/acme/api" }
const memory = { id: "memstore_notes", type: "memory_store" }

it("rotates only the named repository in the documented Session example", async () => {
	const guide = await readFile(
		new URL("../../apps/docs/guides/work-on-a-github-repo.mdx", import.meta.url),
		"utf8",
	)
	const rotations = guide.split("## Rotate the token\n")[1]
	const source = rotations?.match(/```ts[^\n]*\n([\s\S]*?)\n```/u)?.[1]
	if (source === undefined) {
		throw new Error("Expected a rotation example.")
	}
	const example = new Script(stripTypeScriptTypes(`(async () => {\n${source}\n})()`))
	const run = (data: ReadonlyArray<typeof target | typeof memory>) => {
		const writes: Array<ReadonlyArray<string>> = []
		const client = {
			sessions: {
				resources: {
					list: async (sessionId: string) => {
						expect(sessionId).toBe(session.id)
						return { data }
					},
					update: async (resourceId: string, params: { readonly session_id: string }) => {
						writes.push([params.session_id, resourceId])
					},
				},
			},
		}
		const rotate = () =>
			Promise.resolve(
				example.runInNewContext({
					client,
					session,
					process: { env: { SESSION_ID: session.id, NEW_GITHUB_TOKEN: "synthetic-token" } },
				}),
			)
		return { rotate, writes }
	}
	for (const data of [[other, memory, target], [target, other], [target]]) {
		const { rotate, writes } = run(data)
		await rotate()
		expect(writes).toEqual([[session.id, target.id]])
	}
	for (const data of [[memory, other], []]) {
		const { rotate, writes } = run(data)
		await expect(rotate()).rejects.toThrow(/repository.*is not mounted/iu)
		expect(writes).toEqual([])
	}
	for (const data of [
		[target, duplicate],
		[duplicate, target],
	]) {
		const { rotate, writes } = run(data)
		await expect(rotate()).rejects.toThrow(/more than one mount/iu)
		expect(writes).toEqual([])
	}
})
