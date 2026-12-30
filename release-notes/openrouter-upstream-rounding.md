# Workflow model steps round OpenRouter fees and upstream charges together

When a workflow model step uses your own provider key through OpenRouter, Checkfu now adds the fee and upstream charges in decimal before rounding up to micro-USD. This prevents an extra micro-USD on some requests. Previously recorded costs stay unchanged.

Config changes: none
