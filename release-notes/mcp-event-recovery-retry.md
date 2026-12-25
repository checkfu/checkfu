# Keep renewing MCP event subscriptions after a failed recovery

An MCP event subscription is renewed from an alarm. When arming the next alarm failed, the failure was only logged and the current alarm counted as done, so after a restart the subscription lapsed and its events stopped. The alarm is now tried again until the next one is armed.

Config changes: none
