# An artifact stays while an agent version or an automation uses it

Deleting an artifact answers 409 while it is a skill of an agent, now also of an older version that a profile or a running experiment uses. The message names the agent, the version, and the profile or experiment.

It also answers 409 with the code `automation_dependency_in_use` while an automation that is not archived, even a paused one, uses the artifact: as a mount or skill of its runs or steps, in an `artifact` step, as the source of `criteria`, or as a skill of the agent version it is pinned to. `error.automation_id` names the automation. An artifact ID that a template fills in at run time is not checked. An older agent version that none of these use does not keep an artifact.

Breaking: `DELETE /v1/artifacts/{artifact_id}` answers 409, where it answered 200, while an older agent version that a profile or a running experiment uses, or an automation that is not archived, uses the artifact. Move the profile, end the experiment, or change or archive the automation first.

Config changes: none
