# Read large Session histories in order

When an Automation updates notes across many Sessions, each chunk continues from the last fully read Session. Before it reports that the notes are caught up, it checks for earlier Sessions that finished another turn during the update.

Config changes: none
