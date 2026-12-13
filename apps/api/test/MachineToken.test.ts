import { describe, expect, it } from "vitest"
import { requireMachineToken } from "../src/Workspace/WorkspaceStorageProxy.ts"

const storage = (authorization?: string) =>
	new Request("http://checkfu-storage.internal/repo/tree", {
		headers: authorization === undefined ? {} : { authorization, "x-kept": "yes" },
	})

describe("requireMachineToken", () => {
	it("admits the machine's bearer token and strips it before forwarding", () => {
		const checked = requireMachineToken(storage("Bearer boot-1"), "boot-1")
		const admitted = "admitted" in checked ? checked.admitted : undefined
		expect(admitted?.headers.get("authorization")).toBeNull()
		expect(admitted?.headers.get("x-kept")).toBe("yes")
		expect(admitted?.url).toBe("http://checkfu-storage.internal/repo/tree")
	})

	it.each([
		{ name: "no header", authorization: undefined, token: "boot-1" },
		{ name: "another token", authorization: "Bearer boot-2", token: "boot-1" },
		{ name: "a prefix of the token", authorization: "Bearer boot", token: "boot-1" },
		{ name: "another scheme", authorization: "Basic boot-1", token: "boot-1" },
		{ name: "a machine with no token", authorization: "Bearer ", token: "" },
		{ name: "an unset token", authorization: "Bearer undefined", token: undefined },
	])("refuses $name", ({ authorization, token }) => {
		const checked = requireMachineToken(storage(authorization), token)
		expect("refused" in checked ? checked.refused.status : 0).toBe(401)
	})
})
