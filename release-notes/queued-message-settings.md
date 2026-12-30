# Keep a queued run’s settings off later messages

An ordinary message or a scheduled message that comes due after a queued run with its own settings now waits for a separate turn. Taking back that run also removes its verification command, spending limit, output schema and replay settings, even when a late steering message still waits for its turn.

Config changes: none.
