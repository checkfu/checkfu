# `checkfu deploy` no longer tells you to create an Environment

The next steps `checkfu deploy` prints after a first deploy were four commands, one of them `environments create --name default`. A Session that names no Environment uses the default one, which Checkfu creates when it is first needed, so the steps are now three: create an agent, create a session with `--agent`, connect to it.

Config changes: none
