import { describe, expect, it } from "@effect/vitest"
import { configuredToolPermission, resolveReviewedPermission } from "../src/Mcp/ToolPermission.ts"

const readOnly = { default_config: { permission_policy: { type: "allow_read_only" } } } as const

describe("configured tool permission", () => {
	it.each([
		["get", "allow"],
		["head", "allow"],
		["post", "ask"],
		["delete", "ask"],
		[undefined, "read_only"],
	] as const)("under allow_read_only, method %s shows %s", (method, shown) => {
		expect(configuredToolPermission(readOnly, "op", method)).toBe(shown)
	})

	it("keeps the existing policies, disabled tools, and fail-closed review policy", () => {
		expect(
			configuredToolPermission(
				{ default_config: { permission_policy: { type: "always_allow" } } },
				"op",
				"post",
			),
		).toBe("allow")
		expect(configuredToolPermission({ default_config: {} }, "op", "get")).toBe("ask")
		expect(
			configuredToolPermission(
				{ default_config: { ...readOnly.default_config, enabled: false } },
				"op",
				"get",
			),
		).toBeNull()
		const review = configuredToolPermission(
			{ default_config: { permission_policy: { type: "review" } } },
			"op",
			"post",
		)
		expect(review).toBe("review")
		expect(resolveReviewedPermission(review)).toBe("ask")
		expect(resolveReviewedPermission(review, "escalate")).toBe("ask")
		expect(resolveReviewedPermission(review, "approve")).toBe("allow")
		expect(resolveReviewedPermission(review, "deny")).toBe("deny")
	})
})
