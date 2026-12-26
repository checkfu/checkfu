import { SkillMount } from "@checkfu/sdk/Schemas"
import type { AgentSkills } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Struct from "effect/Struct"

export { AgentSkills } from "@checkfu/sdk/Schemas"

const NO_AGENT_SKILLS = "[]"
export const MAX_AGENT_SKILLS_TEXT_LENGTH = 65_536

export const StoredAgentSkill = Schema.Struct(
	Struct.pick(SkillMount.fields, ["artifact_id", "version", "manifest", "name", "description"]),
)
export type StoredAgentSkill = typeof StoredAgentSkill.Type

const StoredAgentSkills = Schema.Array(StoredAgentSkill)
const StoredAgentSkillsText = Schema.String.check(Schema.isMaxLength(MAX_AGENT_SKILLS_TEXT_LENGTH))

const AgentSkillsText = StoredAgentSkillsText.pipe(
	Schema.withDecodingDefaultKey(Effect.succeed(NO_AGENT_SKILLS)),
	Schema.withConstructorDefault(Effect.succeed(NO_AGENT_SKILLS)),
)

const skillsJson = Schema.fromJsonString(StoredAgentSkills)
const encodeSkills = Schema.encodeUnknownOption(skillsJson)
const readSkills = Schema.decodeOption(skillsJson)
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
