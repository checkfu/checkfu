# The CLI no longer asks for a harness

`checkfu run` and `checkfu doctor` lose their `--harness` flag, whose only value was `pi`. Remove it from scripts: both commands now refuse it as an unknown flag. `checkfu doctor --probe --model MODEL` works on its own, where before it also needed `--harness pi`.

The report of `checkfu doctor` has one `models` object with `status`, `sample_models`, `error_message` and `probe`, in place of the `harnesses` list that always held one entry. A script that read `.harnesses[0].status` reads `.models.status`.

Config changes: none.
