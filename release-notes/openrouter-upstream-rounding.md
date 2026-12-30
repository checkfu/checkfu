# OpenRouter fees and upstream charges round together

When OpenRouter uses your own provider key, Checkfu now adds the fee and upstream charges in decimal before rounding up to micro-USD. This prevents an extra micro-USD on some requests. Previously recorded costs stay unchanged.

Config changes: none
