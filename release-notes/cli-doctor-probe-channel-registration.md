# `checkfu doctor --probe` and `checkfu channels add` fail when the thing they check did not work

- `checkfu doctor --probe` on a deployment that lists no model, without `--model`, ran no probe and exited 0. It now prints the report, then exits 1 with "The probe did not run: this deployment lists no model" and how to add one.
- `checkfu channels add` for a channel whose webhook was not registered (`registration.status` is `failed`) waited up to five minutes for a message that could not arrive, or exited 0 with `--no-wait`. It now prints the channel, then exits 1 at once with the reason and the command that revokes the channel.

Breaking: two commands exit 1 where they exited 0. `checkfu doctor --probe` without `--model` on a deployment that lists no model: name a model with `--model`, or drop `--probe` to check only the connection. `checkfu channels add` for a channel whose registration failed, also with `--no-wait` and on a re-run: a script that only needs the channel reads it from the JSON output, which is still printed; to get a working channel, revoke it with `checkfu inbound-channels revoke --channel-id <id>` and add it again.

Config changes: none
