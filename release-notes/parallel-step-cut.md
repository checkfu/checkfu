# An interrupted parallel step runs each branch once

When a run was interrupted while it started the branches of a `parallel` step, a branch could already be at work by the time the run was picked up again. The run then started that branch a second time from its beginning, so its steps were sent twice. A branch could also start without the results of the steps before it, and a run whose branches had all ended by then waited for them until its deadline. A branch now starts once, with its inputs, and the run goes on when all of them have ended.

Config changes: none
