# Give each run of an Automation a spending limit

Set `run_budget_micro_usd` on an Automation to limit what one run may spend on models, in millionths of a US dollar. An Automation without the field has no such limit, as before. Set it through the API, in the Automation's project file, or in the workflow YAML in the Dashboard. To remove it, send `null` in an update, or take the line out of the file or the YAML.

The limit covers the run's `model`, `consolidate` and `decide` steps, the Sessions its `agent` and `batch` steps start, their subagents, and the runs it starts. While the run goes on, every turn of these Sessions and subagents counts, whoever started it. A new turn in such a Session after the run has ended, and the subagents that turn starts, are not held by it. Workspace budgets still count them.

- Once the run has spent its budget, the next model request is refused with `budget_reached`, and no further Session or subagent is started. Requests already sent finish and still count.
- A request of a Session or subagent whose cost never becomes known, for example because it was stopped halfway, counts at the most it was expected to cost. When no maximum is known for a request, as for one of a `model` or `decide` step, further requests are refused with `budget_unavailable`. The same holds while the run's total cannot be read. `subagent_start` then answers why, and creates no subagent.
- Reading one run returns `budget`: the limit the run started with (`limit_micro_usd`), what counts so far (`spent_micro_usd`), the requests whose cost is not known (`unpriced_requests`) and the most those were expected to cost (`unpriced_micro_usd`, null when that is not known). Lists of runs do not carry it. A run's page in the Dashboard shows the same under Model spend.

Config changes: none
