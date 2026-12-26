# A refused approval names its run

- When an answer in the Dashboard's approvals inbox comes too late, because someone else answered or the approval expired, the message now has a link to that run. **Refresh** removes the message.
- An automation's run history shows "Waiting in 2 branches" for a run that waits inside parallel branches. The link opens the run, where each branch can be answered.
- A workflow that leads back to an earlier node is still refused, and the error now says how to repeat steps: with `repeat` on an `if` or `decide` node.

Config changes: none.
