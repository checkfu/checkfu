# Choose the Agent and environment of a workflow step in the Dashboard

An Agent step in the workflow editor now lets you choose its Agent and environment when the automation has no default for them. Before, saving such a step was refused, and you had to discard the workflow changes to set the defaults first. A step that already names its own Agent or environment lets you change it in the same place.

The workflow can be saved once the version of a newly chosen Agent is known. The choice is kept while you open another step, and a failed read says so and can be tried again.

A step keeps the Agent version that was newest when you chose it, or the baseline version while an experiment runs.

- When the automation has a default, a step that names its own Agent or environment has a button to use the automation's again.
- A step whose saved Agent or environment is archived shows its name with "(archived)". Archived ones are not offered for a new choice.
- When a save is refused because a step has no Agent, environment or task, the editor opens that step and puts the focus on the empty field.

Config changes: none
