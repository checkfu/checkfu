# Keep conversation settings when replacing channels

When a channel file omits `agent_updates`, `checkfu apply` now preserves the existing setting during secret rotation and changes to secret variable names. New channels still use the server default.

Before writing a project, `checkfu export` lists the Agent and Automation files whose provider credential IDs need replacement in another workspace. It leaves the IDs in the files for same-workspace use.

Config changes: none
