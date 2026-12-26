# A failed automation run says what happened and where

The error message of a failed run now says what went wrong and what to check. A failure in a parallel path names the path and its step. A failed child run names the step it failed at. A `model` step gives the HTTP status of the provider's refusal, an agent step gives the reason its turn stopped, and a step that lost its memory store, File, Artifact, agent, Session or credential says which kind is missing.

A signed webhook or an MCP event sent to an automation that is full now answers `This automation has too many unfinished runs.`, as the API does. The values of `error.type` have not changed.

Config changes: none
