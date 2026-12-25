import { afterEach, expect, it, vi } from "vitest"
import { deploymentApiUrl } from "../src/deployment-api-url.ts"
import { pageBindings } from "../src/inbound-endpoints.ts"

afterEach(() => {
	vi.unstubAllGlobals()
})

it.each([
	["the deployment's API URL", deploymentApiUrl],
	["the incoming endpoints", () => pageBindings(null)],
])("says that the connection was lost while reading %s", async (_name, read) => {
	vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")))
	await expect(read()).rejects.toThrow("The connection was lost before Checkfu answered.")
})
