# A turn stopped by a budget names the budget

When a turn ends with `budget_reached` or `budget_unavailable`, its `session.status_idle` event now carries `budget_stop`. It holds `reason` (`limit_reached` or `unpriced_request`) and `budget` (`id`, `name`, `scope_kind`), which is null when the session's own spend limit stopped the turn. A budget also answers `blocked_by_unpriced_request`: true while a request of unknown price keeps it from admitting requests in the current window. Raise its `hard_limit` or pause it to clear that.

Config changes: none.
