# Keep session progress when automation runs overlap

A cancelled run can no longer advance a sessions step. If overlapping runs read from the same position, the first successful run to save its progress keeps it. The next run may read some sessions again. It still checks sessions waiting for a matching status.

During a rolling upgrade, an older worker that retries a completion after a lost reply can also cause a repeat read.

Config changes: none
