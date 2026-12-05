import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	coreArtifactLocation,
	corePageTitle,
	coreSectionFor,
	coreSidebarGroups,
} from "../src/effect-ui/CoreDashboard.ts"
import { coreRouteDefinitions, DashboardRoute, isCoreRoute } from "../src/effect-ui/routes.ts"

describe("CoreDashboard", () => {
	it("partitions workspace routes cleanly from shell routes", () => {
		const coreDefs = coreRouteDefinitions()
		expect("Sessions" in coreDefs).toBe(true)
		expect("SignIn" in coreDefs).toBe(false)
		expect("Home" in coreDefs).toBe(false)
		expect("NotFound" in coreDefs).toBe(false)

		const sessions = Option.getOrThrow(DashboardRoute.parse("/sessions?status=running"))
		expect(isCoreRoute(sessions)).toBe(true)

		const artifact = Option.getOrThrow(
			DashboardRoute.parse("/artifacts/art_123?version=2&path=README.md"),
		)
		expect(isCoreRoute(artifact)).toBe(true)
		if (isCoreRoute(artifact)) {
			expect(coreArtifactLocation(artifact)).toEqual({
				id: "art_123",
				version: 2,
				path: "README.md",
			})
			expect(corePageTitle(artifact)).toBe("Artifacts")
		}

		const newAutomation = Option.getOrThrow(DashboardRoute.parse("/automations/new"))
		expect(isCoreRoute(newAutomation)).toBe(true)
		if (isCoreRoute(newAutomation)) {
			expect(corePageTitle(newAutomation)).toBe("New automation")
			expect(coreArtifactLocation(newAutomation)).toBeNull()
		}

		for (const shellPath of ["/", "/sign-in", "/missing-route"]) {
			const parsed = Option.getOrThrow(DashboardRoute.parse(shellPath))
			expect(isCoreRoute(parsed)).toBe(false)
		}
	})

	it("keeps sidebar groups and section lookups aligned", () => {
		expect(coreSidebarGroups.map((group) => group.label)).toEqual([
			"Work",
			"Resources",
			"Connections",
		])
		expect(coreSectionFor("/sessions/sess_123")?.href).toBe("/sessions")
		expect(coreSectionFor("/memory-stores/ms_123/memories/mem_1")?.href).toBe("/memory-stores")
		expect(coreSectionFor("/unknown")).toBeUndefined()
	})
})
