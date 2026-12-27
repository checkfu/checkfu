# Keep concurrent budget changes from overwriting each other

A budget edit now returns HTTP 409 if another edit changes the name, action or limits between the API reading and saving the budget. Read the latest budget and retry your change. A rename can no longer silently undo a concurrent spending limit reduction.

Config changes: none
