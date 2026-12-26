# Apply checks an Agent's Skills before it creates anything

`checkfu apply` now reads each Skill that a new or changed Agent file names while it plans. If the workspace has no such Artifact, or the Artifact is not a Skill, the plan blocks the Agent and says why, and nothing is created. Before, `apply` stopped at that Agent after it had created the resources in front of it.

A key that cannot read Artifacts can still apply. The API then checks the Skill when it creates or updates the resource.

Config changes: none
