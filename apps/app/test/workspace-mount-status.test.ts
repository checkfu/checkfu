import { describe, expect, it } from "vitest"
import { MountStatus } from "../src/effect-ui/WorkspaceData.ts"
import { mountStatus } from "../src/pages/workspace-mount-status.ts"

const artifact = (key: string, artifactId: string, mountPath = "") => ({
	key,
	type: "artifact" as const,
	artifactId,
	version: "",
	mountPath,
})

const found = (id: string, name: string) => ({
	ref: { kind: "artifact" as const, id },
	result: MountStatus.Active({ label: `${name} (v1)`, name }),
})

describe("mountStatus", () => {
	it("marks both artifacts whose names give them the same default directory", () => {
		const rows = [artifact("a", "art_1"), artifact("b", "art_2")]
		const lookups = [found("art_1", "Run report"), found("art_2", "Run Report")]
		const status = mountStatus(rows, lookups, false)
		expect([...status.errors]).toEqual([
			["a", "Choose a different directory for each Artifact."],
			["b", "Choose a different directory for each Artifact."],
		])
		expect(status.valid).toBe(false)
	})

	it("accepts same-named artifacts once one has its own directory", () => {
		const rows = [artifact("a", "art_1"), artifact("b", "art_2", "older-report")]
		const lookups = [found("art_1", "Run report"), found("art_2", "Run report")]
		const status = mountStatus(rows, lookups, false)
		expect(status.errors.size).toBe(0)
		expect(status.valid).toBe(true)
	})

	it("marks a typed directory that equals another artifact's default one", () => {
		const rows = [artifact("a", "art_1"), artifact("b", "art_2", "run-report")]
		const lookups = [found("art_1", "Run report"), found("art_2", "Other")]
		expect(mountStatus(rows, lookups, false).errors.size).toBe(2)
	})
})
