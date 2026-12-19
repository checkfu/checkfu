# `--transform` refuses expressions it cannot evaluate

`--transform` used to print `null` and exit 0 for an expression it did not understand. It now exits 2 with `--transform does not support '<part>'` and the forms it does support. A pick may now end a path, so `checkfu agents list --transform 'data.#.{id,name}'` lists each agent's id and name.

Config changes: none
