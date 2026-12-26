# An Agent stays while a `consolidate` step reads its Sessions

An Automation with a `consolidate` step keeps the Agent that the step's `agent_id` names, as it keeps the memory store it writes to and the Agents of its other steps. This holds for Automations that are already saved too.

Breaking: `POST /v1/agents/{agent_id}/archive` answers `409 automation_dependency_in_use` while a live Automation has a `consolidate` step for that Agent. The answer names the Automation in `automation_id`. Change or archive that Automation first.

Breaking: creating an Automation with a `consolidate` step, or changing one to name another Agent, answers 404 when the workspace has no such Agent and 409 when the Agent is archived. An Automation whose step already names such an Agent can still be edited.

Config changes: none.
