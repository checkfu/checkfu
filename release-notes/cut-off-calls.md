# A tool call cut off at the output limit no longer ends the turn

When a model's reply reached its output limit inside a tool call, such as one writing a long file, the turn failed with "Model hit length limit while emitting a tool call". The model is now told that the call did not run and to work in smaller steps, and the turn goes on. After two such replies in a row, the third fails the turn as before.

A turn that Checkfu continued, after a reply cut off at the limit or one that did not match its output schema, now records every tool call it made. Before, calls made after the continuation ran but were missing from the session's events and from the run's `tool_calls`.

Config changes: none.
