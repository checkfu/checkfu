import type { SkillReading } from "./SkillReader.ts"

export const readSkill = async (markdown: string): Promise<SkillReading> => {
	const { isModelInvocable, parseSkill } = await import("agents/skills")
	const parsed = parseSkill(markdown)
	const problem = parsed.ok ? parsed.warnings[0] : parsed.error
	if (!parsed.ok || problem !== undefined) {
		// The parser ends its sentences; whoever shows this message ends it again.
		const message = problem?.message ?? "its SKILL.md cannot be read"
		return { ok: false, message: message.endsWith(".") ? message.slice(0, -1) : message }
	}
	if (!isModelInvocable(parsed.value)) {
		return {
			ok: false,
			message:
				"it sets disable-model-invocation, and a session has no way to invoke a skill other than the model's",
		}
	}
	return { ok: true, name: parsed.value.name, description: parsed.value.description }
}
