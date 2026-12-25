# `checkfu doctor --probe` and `checkfu channels add` fail when the thing they check did not work

- `checkfu doctor --probe` on a deployment that lists no model, without `--model`, ran no probe and exited 0. It now prints the report, then exits 1 with "The probe did not run: this deployment lists no model" and how to add one.
- `checkfu channels add` for a channel whose webhook was not registered (`registration.status` is `failed`) waited up to five minutes for a message that could not arrive, or exited 0 with `--no-wait`. It now prints the channel, then exits 1 at once with the reason and the command that revokes the channel.

Config changes: none
