import { expect, it } from "vitest"
import { isInheritedSessionEnd, submittedSessionEventId } from "../src/Session/Session.id.ts"

it.each([
	["session.status_terminated", "terminated:123"],
	["session.status_terminated", "term:1:2"],
	["session.archived", "archived:123"],
] as const)("recognizes a fork's inherited %s (%s)", (type, command) => {
	const source = "sess_parent"
	const event = submittedSessionEventId(source, command)
	expect(isInheritedSessionEnd(source, type, event)).toBe(false)
	expect(isInheritedSessionEnd("sess_parent_fork", type, event)).toBe(true)
	expect(
		isInheritedSessionEnd(source, type, submittedSessionEventId("sess_parent_fork", command)),
	).toBe(true)
	expect(isInheritedSessionEnd("sess_nested", type, event)).toBe(true)
	expect(isInheritedSessionEnd(source, type, "opaque")).toBe(false)
	expect(
		isInheritedSessionEnd(source, "user.message", submittedSessionEventId("sess_nested", command)),
	).toBe(false)
})
