# Measure agent outcomes by version and day

Create up to 50 goals per workspace using the root key. POST /v1/goals takes an agent_id, a name and a matcher. An event matcher uses an event_type. An output matcher checks a valid structured reply for an exact scalar value at a path such as ["items", "0", "accepted"].

Use GET /v1/goals to list goals and GET /v1/goals/{goal_id}/rate to page through daily hits, runs and rates by agent version. To compare weeks, divide the total hits by the total runs in each week. Goals measure runs that settle after creation. DELETE /v1/goals/{goal_id} stops measurement.

Config changes: none.
