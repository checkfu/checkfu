# The nightly lessons recipe fits its Sessions into one message

The **Write nightly lessons** recipe reads up to ten Sessions a night. Ten long transcripts did not fit into the curator's message, so the run failed with `prompt_too_long`, and because a failed run leaves its Sessions for the next one, every later night failed the same way. A new step gives each transcript an equal share of the message and keeps the end of each. The curator is asked to keep the lessons under 12,000 characters.

An Automation made from the recipe before keeps its old steps. To fix it, add the `fit` step from the recipe, or lower `limit` to 2.

Config changes: none.
