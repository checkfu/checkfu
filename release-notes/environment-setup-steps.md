# An environment's setup runs in steps

`setup.steps` runs up to 50 steps in order, each a bash `command` with its own `cwd` and `env`. The first step that fails stops the setup, and its output names the step. `setup.script` still works as a single step; an environment gives one or the other.

Config changes: none
