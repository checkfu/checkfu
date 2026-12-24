# Move a budget's default warning with its limit

A budget made without `soft_limit` warns at 80% of `hard_limit`. Changing `hard_limit` left the warning at 80% of the old limit, so a budget raised from $50 to $500 still warned at $40. An update that leaves `soft_limit` out now moves a warning that is at 80% of the old limit to 80% of the new one. This includes a `soft_limit` you set to exactly 80% yourself. Any other value stays, or drops to the new `hard_limit` if it was higher. A budget already changed keeps its old warning: set `soft_limit` once to move it.

`checkfu apply` created a budget with a `hard_limit` of 1 and no `soft_limit` with a warning at 0, which showed as reached before anything was spent. It now warns at 1, as the API does.

Config changes: none.
