# `checkfu run` reports a turn that failed

A turn that ended in a `session.error` (a rejected model key, retries exhausted) or a spend limit made `checkfu run` exit 0, and in a terminal it printed nothing. Now `run` prints why on stderr and exits non-zero: `6` when the model provider rejected its key, `1` otherwise. The JSON output gains `error`, with the type and message of the turn's last `session.error`.

Config changes: none
