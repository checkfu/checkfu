# Local tools and the CLI say when a turn was interrupted

The result of `runWithLocalTools` (TypeScript) and `run_with_local_tools` (Python) has `interrupted` when an interrupt ended the turn. Its stop reason stays `end_turn`, so until now such a result looked like a reply. In TypeScript the field is left out for every other turn; in Python it is `False`. A server up to 0.0.9 does not send it.

`checkfu sessions connect` prints `[status: idle (interrupted)]` at the end of such a turn, and `checkfu run` says that the run `was interrupted` instead of `ended stopped (end_turn)`. Exit codes do not change.

Config changes: none.
