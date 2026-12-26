# Save an Artifact on every run of a workflow

The `expected_version` of a workflow step that saves an Artifact or Skill can now be a template, such as `{{nodes.read.output.version}}`. A scheduled Automation can read an Artifact, change it and save the next version on every run. If the template does not resolve to a whole number, the step fails with `workflow_artifact_version_invalid` and nothing is written. A fixed number works as before. In the Dashboard's workflow editor, the field takes a number or a reference and offers the numbers of a loaded sample or earlier step output.

Breaking: in the TypeScript SDK, `expected_version` of a workflow step that saves an Artifact or Skill is now `number | string`. Code that reads it from an Automation must accept both.

Config changes: none
