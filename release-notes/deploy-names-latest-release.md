# checkfu deploy says which release the stage is on and which is latest

A deploy that picks the latest release first prints the stage's current release and the latest one, such as "This stage is on v0.0.6; the latest release is v0.0.7." A release manifest in a newer format than the CLI reads fails with "This release needs a newer Checkfu CLI: run `npx checkfu@latest deploy`" instead of a decode error.

Config changes: none
