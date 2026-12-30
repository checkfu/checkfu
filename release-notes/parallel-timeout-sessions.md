# Keep Sessions progress when a parallel child times out

An Automation that handles a child timeout and finishes successfully now keeps the progress of a parallel Sessions read. Its next run no longer reads those Sessions again because the parent started waiting for the remaining branches.

Config changes: none
