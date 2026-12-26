# Reading a calibration uses saved answers; asking again needs `automations:write`

`GET /v1/automations/{automation_id}/nodes/{node}/calibration` compares thresholds from the answers saved for each labelled example. Asking the decision model again needs `automations:write`; saved answers can be read with `automations:read`. A caller without `automations:write` gets a 403 that says so as soon as one labelled example has no saved answer for the current question.

In an archived or a paused workspace the decision model is not asked. Saved answers can still be read there. When an answer is missing, the call returns a 409 with the code `resource_archived` or `workspace_paused`.

Breaking: an API key with only `automations:read`, or the key of a workspace viewer, gets a 403 from this endpoint when a labelled example has no saved answer. Use a key with `automations:write` once to save the answers; `automations:read` can then read them.

Config changes: none.
