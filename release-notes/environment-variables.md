# An environment sets variables for its machine

An environment's config takes `env`: up to 100 variables, set for its setup and for every command the agent runs. A name cannot start with `CHECKFU_`. A variable a credential or a mounted repository sets wins over one of the same name. Changing the variables rebuilds the environment's setup layer. Environments without variables keep their layers.

Config changes: none
