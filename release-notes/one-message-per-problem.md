# A wrong field in a workflow step is explained once

A field that a `wait` step does not take printed the same advice twice. It now prints once. An unknown field in a `parallel` branch now says what a branch takes. Before, `type: code` in a branch answered `Unknown field "type"`, although `type` is a valid field there.

Config changes: none
