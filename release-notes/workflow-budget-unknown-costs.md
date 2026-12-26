# A workflow's budget counts a request of unknown cost at the most it was expected to cost

A model request can end without a known cost, for example when it is stopped halfway. Toward a workflow's `run_budget_micro_usd` such a request of a Session or subagent counts at the most it was expected to cost, and the run goes on while there is room.

Reading a run shows that amount as `budget.unpriced_micro_usd`, next to `spent_micro_usd`. Once the two together reach the limit, further requests are refused with `budget_reached`. When no maximum is known for a request, as for a request of a model or decide step, `unpriced_micro_usd` is null and further requests are refused with `budget_unavailable`.

Config changes: none
