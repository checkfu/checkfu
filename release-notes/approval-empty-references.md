# A waiting approval names the values its message is missing

An approval step's message can refer to a field that the run did not receive, such as `{{trigger.body.amount}}` in a run started without an `amount`. The message then has a gap: "Pay the refund of  EUR?".

The run's `wait` now has `absent_references`, a list of these references as the message writes them, such as `["trigger.body.amount"]`. An approval inside a parallel branch has the same list in `branch_waits`. The field is left out when every reference had a value. A field that was sent as `null` or as an empty value is not listed.

The list only informs. The message is the same as before, and the approval can be answered as usual. A run that already waited before the upgrade has no list.

Config changes: none.
