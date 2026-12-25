# The audit log names a webhook's address without its query

Audit records of a webhook's creation, change and deletion now name its `url` without the query. A change of only the query is still recorded, with the same address before and after. The webhook itself keeps its full address. Records written before this release stay as they are until they expire after 30 days.

Config changes: none.
