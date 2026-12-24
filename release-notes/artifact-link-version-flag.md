# `checkfu artifacts create-link` takes `--at-version`

The flag that chooses which artifact version to share is `--at-version`, as in `artifacts download` and the other commands that read a version. Before, it was `--current-version`, which elsewhere means the version a change expects to replace.

Config changes: none. Scripts that pass `--current-version` to `artifacts create-link` need `--at-version`.
