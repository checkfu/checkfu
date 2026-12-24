# The live view says what each browser tab shows

`POST /v1/sessions/{session_id}/browser/live_view` now also returns `tabs`: each open tab with its page's address, its title and its own live link. Before, it returned one link and nothing about the page, so an app could not label the view or offer the other tabs. `url` is unchanged and is the first tab's.

Config changes: none.
