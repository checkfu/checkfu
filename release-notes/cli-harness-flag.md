# The CLI no longer asks for a harness

`checkfu run` and `checkfu doctor` lose their `--harness` flag, whose only value was `pi`. `checkfu doctor --probe --model MODEL` works on its own, where before it also needed `--harness pi`.

The report of `checkfu doctor` has one `models` object with `status`, `sample_models`, `error_message` and `probe`, in place of the `harnesses` list that always held one entry.

Breaking: `checkfu run` and `checkfu doctor` refuse `--harness` as an unknown flag. Remove it from scripts. A script that read `.harnesses[0].status` from the report of `checkfu doctor` reads `.models.status`.

Config changes: none.
