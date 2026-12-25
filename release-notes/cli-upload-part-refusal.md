# `checkfu files upload` reports a refused part at once

A file over 16 MiB is sent in parts. A part the API refused, such as with 401, 403 or 413, was sent three more times over 3.5 seconds before the refusal was printed. A part is now sent again only when asking again can help: no answer, 408, 429 or a 5xx.

Config changes: none
