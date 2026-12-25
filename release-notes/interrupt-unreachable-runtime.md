# An interrupted run ends as stopped when its runtime cannot be reached

- When you interrupt a run and its agent runtime cannot be reached, the run now ends as `stopped` with the stop reason `end_turn` and no error, like any other interrupted run. Before, it ended as `failed` with a `harness_unavailable` error. The API's log still says that the runtime could not be reached.

Config changes: none.
