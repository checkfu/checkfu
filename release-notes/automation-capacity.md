# Concurrent Automation creates respect the last available slot

When two requests compete for the last live Automation in a workspace, one succeeds and the other receives HTTP 429. Session follow-ups also count toward the workspace limit and keep their own limit of three per Session. Archiving a live Automation frees its slot.

Config changes: none.
