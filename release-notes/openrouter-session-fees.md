# Sessions round OpenRouter fees and upstream charges together

When you use your own provider key through OpenRouter, Sessions now add the streamed fees and upstream costs in decimal before rounding to micro-USD. This prevents an extra micro-USD on some requests. Previously recorded costs stay unchanged.

Config changes: none
