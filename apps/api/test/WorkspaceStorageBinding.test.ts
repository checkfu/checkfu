import { describe, expect, it } from "vitest"
import {
	bindWorkspaceStorage,
	resolveWorkspaceStorageScope,
} from "../src/Workspace/SessionWorkspace.do.ts"
import { AGENT_COMMIT } from "../src/Workspace/WorkspaceMachine.ts"

const kvStore = (discarded = false) => {
	const values = new Map<string, unknown>(discarded ? [["discarded", true]] : [])
	return {
		get: <A>(key: string) => values.get(key) as A | undefined,
		put: (key: string, value: unknown) => {
			values.set(key, value)
		},
	}
}

const scope = { tenantId: "ten_1", lineageId: "sess_1", refName: "refs/heads/main" }
const target = { ...scope, headCommitId: null }

describe("bindWorkspaceStorage", () => {
	it("binds the session's lineage and ref once, after initializing the lineage", async () => {
		const kv = kvStore()
		const asked: Array<string> = []
		const bind = () =>
			bindWorkspaceStorage({
				kv,
				target: () => {
					asked.push("target")
					return Promise.resolve(target)
				},
				initLineage: (tenantId, lineageId) => {
					asked.push(`init ${tenantId} ${lineageId}`)
					return Promise.resolve()
				},
			})
		expect(await bind()).toBe(true)
		expect(await bind()).toBe(true)
		expect(asked).toEqual(["target", "init ten_1 sess_1"])
		expect(resolveWorkspaceStorageScope(kv, "sess_1")).toEqual({ ...scope, sessionId: "sess_1" })
		expect(kv.get(AGENT_COMMIT)).toBeUndefined()
	})

	it("starts a fork's machine from the commit its ref was forked at", async () => {
		const kv = kvStore()
		const fork = { ...scope, refName: "refs/heads/fork/sess_2", headCommitId: "commit_1" }
		expect(
			await bindWorkspaceStorage({
				kv,
				target: () => Promise.resolve(fork),
				initLineage: () => Promise.resolve(),
			}),
		).toBe(true)
		expect(resolveWorkspaceStorageScope(kv, "sess_2")?.refName).toBe("refs/heads/fork/sess_2")
		expect(kv.get(AGENT_COMMIT)).toBe("commit_1")
	})

	it("leaves a discarded workspace unbound", async () => {
		const kv = kvStore(true)
		const bound = await bindWorkspaceStorage({
			kv,
			target: () => Promise.reject(new Error("not asked")),
			initLineage: () => Promise.reject(new Error("not asked")),
		})
		expect(bound).toBe(false)
		expect(resolveWorkspaceStorageScope(kv, "sess_1")).toBeNull()
	})

	it("does not bind when the workspace is discarded while the lineage initializes", async () => {
		const kv = kvStore()
		const bound = await bindWorkspaceStorage({
			kv,
			target: () => Promise.resolve(target),
			initLineage: () => {
				kv.put("discarded", true)
				return Promise.resolve()
			},
		})
		expect(bound).toBe(false)
		expect(resolveWorkspaceStorageScope(kv, "sess_1")).toBeNull()
	})
})
