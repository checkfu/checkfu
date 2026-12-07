import {
	MAX_SESSION_SKILLS,
	PositiveInt,
	SessionResourceId,
	SkillMount,
	skillMountPath,
} from "@checkfu/sdk/Schemas"
import type { AgentSkills, SessionMounts } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"

export { AgentSkills } from "@checkfu/sdk/Schemas"

export const NO_AGENT_SKILLS = "[]"
export const NO_SKILL_HISTORY = "[]"
export const MAX_AGENT_SKILLS_TEXT_LENGTH = 65_536

export const StoredAgentSkill = Schema.Struct(
	Struct.pick(SkillMount.fields, ["artifact_id", "version", "manifest", "name", "description"]),
)
export type StoredAgentSkill = typeof StoredAgentSkill.Type

const StoredAgentSkills = Schema.Array(StoredAgentSkill)
const SkillHistory = Schema.Array(
	Schema.Struct({ version: PositiveInt, skills: StoredAgentSkills }),
)

export const StoredAgentSkillsText = Schema.String.check(
	Schema.isMaxLength(MAX_AGENT_SKILLS_TEXT_LENGTH),
)

export const AgentSkillsText = StoredAgentSkillsText.pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(NO_AGENT_SKILLS)),
	Schema.withConstructorDefault(Effect.succeed(NO_AGENT_SKILLS)),
)

const skillsJson = Schema.fromJsonString(StoredAgentSkills)
const historyJson = Schema.fromJsonString(SkillHistory)
const encodeSkills = Schema.encodeUnknownOption(skillsJson)
const readSkills = Schema.decodeOption(skillsJson)
const encodeHistory = Schema.encodeUnknownSync(historyJson)
const readHistory = Schema.decodeOption(historyJson)
const fits = Schema.is(AgentSkillsText)

const storedSkills = (text: string): ReadonlyArray<StoredAgentSkill> =>
	Option.getOrElse(readSkills(text), () => [])

export const encodeAgentSkills = (skills: ReadonlyArray<StoredAgentSkill>): string | undefined =>
	Option.getOrUndefined(Option.filter(encodeSkills(skills), fits))

export const decodeAgentSkills = (text: string): AgentSkills =>
	storedSkills(text).map(({ artifact_id, version }) => ({
		type: "skill" as const,
		artifact_id,
		version,
	}))

export const appendSkillHistory = (
	history: string,
	previous: string,
	version: number,
	next: string,
): string =>
	next === previous
		? history
		: encodeHistory([
				...Option.getOrElse(readHistory(history), () => []),
				{ version, skills: storedSkills(next) },
			])

export const historicalAgentSkills = (history: string, pinned: number): string =>
	encodeAgentSkills(
		Option.getOrElse(readHistory(history), () => [])
			.filter((entry) => entry.version <= pinned)
			.at(-1)?.skills ?? [],
	) ?? NO_AGENT_SKILLS

export const pinnedAgentSkills = (
	agent: { readonly version: number; readonly skills: string; readonly skill_history: string },
	pinned: number,
): string =>
	pinned >= agent.version ? agent.skills : historicalAgentSkills(agent.skill_history, pinned)

export const withAgentSkillMounts = (
	sessionId: string,
	resources: SessionMounts,
	skills: string | undefined,
): SessionMounts => {
	if (skills === undefined) {
		return resources
	}
	const taken = new Set(resources.map((resource) => resource.mount_path))
	const listed = resources.flatMap((resource) =>
		resource.type === "skill" ? [resource.artifact_id] : [],
	)
	const room = MAX_SESSION_SKILLS - listed.length
	const added = storedSkills(skills)
		.filter(
			(skill) => !listed.includes(skill.artifact_id) && !taken.has(skillMountPath(skill.name)),
		)
		.slice(0, Math.max(0, room))
		.map((skill, index): SkillMount => ({
			id: SessionResourceId.make(`sesrsc_${sessionId}_skill_${index}`),
			type: "skill",
			artifact_id: skill.artifact_id,
			version: skill.version,
			manifest: skill.manifest,
			name: skill.name,
			mount_path: skillMountPath(skill.name),
			description: skill.description,
		}))
	return added.length === 0 ? resources : [...resources, ...added]
}
