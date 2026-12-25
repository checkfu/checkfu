# Write File steps are checked when you save

Saving a workflow checks the file name and text content type of each Write File step and names the step that needs a change. Values that come from a template are checked when the run reaches the step.

Breaking: creating or updating an automation is refused when a Write File step has a fixed name with a folder in it or a fixed content type that is not text. A run cannot complete such a step.

Config changes: none
