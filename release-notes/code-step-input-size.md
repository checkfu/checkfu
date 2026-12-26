# The input size of a code step

The error `code_input_too_large` names the size of the script's input and the most it may have, 1 MiB. The delivery and the outputs of all earlier steps count together, also those the script does not read. To stay under it, return less from an earlier step. The Limits page and the Automations page say the same.

The Sessions page says how a replayed turn gets large tool results: the model reads at most the first 51,200 bytes of each.

Config changes: none.
