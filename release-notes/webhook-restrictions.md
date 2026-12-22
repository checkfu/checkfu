# Withhold webhook deliveries with unreadable filters

Checkfu logs a warning and skips a recipient with malformed filters. A restriction from a newer release triggers an isolated retry for that recipient within the existing 14-day event retention window. Other matching endpoints continue to receive the event.

Config changes: none
