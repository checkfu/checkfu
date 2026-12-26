# Model steps on OpenAI count at the listed price

A `model` or `consolidate` step of a workflow that uses an OpenAI provider credential is now recorded with its cost, at the same listed price as a Session. It was recorded without a price, so usage left its cost out, and one such step made a blocking spend budget refuse every later model request it covers.

Budgets are reached sooner: OpenAI steps now count toward spend budgets and `run_budget_micro_usd`. Check the limits you set for Automations with such steps. Usage already recorded stays as it is.

A budget that an earlier step without a price has blocked stays blocked. Raise its `hard_limit`, pause it or archive it, or wait until its window ends. A budget with a `lifetime` window does not end by itself.

Tokens that the provider read from its cache now count at the cached price where the list has one, for every provider whose listed price is used. Without one they count at the input price, as before.

A refusal after a request without a price now says that the earlier request may be from another run or a Session.

Config changes: none
