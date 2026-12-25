# A model request's cost is always counted in the session's spend

A session could lose the cost of a model request if it restarted just after the request was recorded as settled. Its spend, and the limit checked against it, then stayed too low. The request and its cost are now stored together.

Config changes: none
