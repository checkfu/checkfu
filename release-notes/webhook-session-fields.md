# Read workspace and fork details from webhooks

The SDK now keeps the turn in checkpoint events, both commit IDs in restore events, and the source session and optional sequence number in fork events. Receivers can read those fields directly from verified event data.

Config changes: none.
