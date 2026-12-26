# A profile takes only a version whose parts still exist

Creating a profile for a fixed agent version, or moving it to one, answers 400 when a skill, subagent or memory store of that version is gone or archived, and names it. The profile then stays as it was. A profile that follows the latest version is not affected.

Breaking: `POST /v1/agents/{agent_id}/profiles` and `POST /v1/agents/{agent_id}/profiles/{name}` answer 400 for a fixed agent version that uses a skill, subagent or memory store that is gone or archived. They answered 201 and 200. Update the agent with the settings of that version, without the missing part, and point the profile at that new version.

Config changes: none
