# Webhooks announce approvals in parallel branches

`automation_run.waiting` is now also sent when an approval, a signal or a delay makes a parallel branch of a run wait. There is one event for each branch that waits, and its `data.id` is the run. Read the run: `branch_waits` has the message, the deadline and the `branch_id` to answer with. Before, a Webhook heard nothing of these approvals.

The API reference, the CLI's help and the MCP server now say until when an approval can be answered and what a repeated or late answer gets.

Config changes: none.
