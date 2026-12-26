# Comparing thresholds asks each labelled example once

When a decision's question, model or credential was changed, "Compare thresholds" asks the decision model again for each labelled example. The answers are now kept with the labels. Comparing again, also after a call that failed part of the way, asks only for the examples that have no answer yet. The answers for the last three versions of the question are kept, so going back to one of them asks nothing.

An answer is deleted with its label, with the stored delivery of its run, and with the Automation.

Config changes: none
