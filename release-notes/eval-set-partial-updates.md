# Concurrent eval set edits preserve both changes

Editing cases while someone changes graders now keeps both updates. Checkfu validates the full set against the 1 MiB limit before saving. If the set keeps changing, retry the update after the conflict response.

Config changes: none
