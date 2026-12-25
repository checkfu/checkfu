# A script step's state is written once

A script step that wrote automation state could lose the whole state, or apply its change twice, when the run was interrupted and picked up again. A counter then went up by two. The run now keeps the script's answer before it applies the change, writes the state in one transaction, and does not run the script again for a step whose answer it has. A script interrupted before it answers still runs again, as before.

Config changes: none
