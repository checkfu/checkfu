# Move a budget's default warning with its limit

A budget made without `soft_limit` warns at 80% of `hard_limit`. Changing `hard_limit` left the warning at 80% of the old limit, so a budget raised from $50 to $500 still warned at $40. The warning now moves to 80% of the new limit. A `soft_limit` you set to another value stays as it is. A budget already changed keeps its old warning: set `soft_limit` once to move it.

Config changes: none.
