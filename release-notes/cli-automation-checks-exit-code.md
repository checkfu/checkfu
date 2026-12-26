# The CLI's automation checks exit 1 when they find a fault

`checkfu automations test` exits 1 when the `verdict` of the test is `failed`, and `checkfu automations test-tools` exits 1 when `problems` is not empty. Standard error says in one line what failed and at which step. Standard output does not change.

A test that stops at a step it does not run, such as a tool call, still exits 0. Standard error now names that step, because nothing after it was checked.

Breaking: `checkfu automations test` and `checkfu automations test-tools` used to exit 0 whenever the API answered. A script that reads `verdict` or `problems` from the JSON output has to accept a non-zero exit code first, for example with `|| true` under `set -e`.

Config changes: none.
