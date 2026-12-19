import type { JsonEnvironment } from "@checkfu/sdk/client"
import { expect, it } from "vitest"
import { changesOf, draftOf } from "../src/environment-draft.ts"

const at = "2026-01-05T12:00:00.000Z"
const environment: JsonEnvironment = {
	id: "env_build",
	type: "environment",
	metadata: {},
	runner_key: null,
	version: 3,
	name: "Build",
	description: null,
	config: {
		type: "cloud",
		networking: { type: "unrestricted" },
		env: { NODE_ENV: "test" },
		setup: { steps: [{ command: "make", cwd: "/workspace/app" }] },
		machine: { instance_type: "standard-2" },
	},
	created_at: at,
	updated_at: at,
	archived_at: null,
}

it("keeps the environment's variables and setup steps when the page changes its networking", () => {
	const draft = draftOf(environment)
	const changes = changesOf(environment, {
		...draft,
		network: { type: "limited", hosts: [], mcp: false, packageManagers: true },
	})
	expect(changes.config).toEqual({
		type: "cloud",
		networking: {
			type: "limited",
			allowed_hosts: [],
			allow_mcp_servers: false,
			allow_package_managers: true,
		},
		env: { NODE_ENV: "test" },
		setup: { steps: [{ command: "make", cwd: "/workspace/app" }] },
		machine: { instance_type: "standard-2" },
	})
})
