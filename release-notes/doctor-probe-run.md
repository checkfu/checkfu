# Doctor reports refused probes and cleans up after capacity errors

`checkfu doctor --probe` now checks how its own run ended. A model refusal exits with a failure even when the model returned text. If the workspace has no room to start the probe, the CLI removes the temporary session.

Config changes: none
