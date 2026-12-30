# An Automation stops at twice a workspace token limit

When a model request takes a blocking token budget to twice its limit, the Automation run now stops before its next step, even without a dollar budget. The run checks the original token count if usage delivery is delayed.

Config changes: none.
