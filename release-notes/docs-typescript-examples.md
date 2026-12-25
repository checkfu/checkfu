# Correct the TypeScript examples in the docs

The example server in "Add an agent to your app" now answers `502` when Checkfu cannot be reached, so one failed request no longer stops it. The webhook receiver's timeout, abort signal and retry setting now apply when it reads an Automation run. The usage example prints totals and groups. The channel bridge, Worker and webhook examples are complete modules, and the SDK reference shows how to fold a Session's events.

If you copied the example server or the webhook receiver, copy them again.

Config changes: none
