# Skip webhook deliveries with unreadable filters

If the current or event-time filters contain malformed or unsupported restrictions, Checkfu skips delivery to that endpoint and logs a warning. Endpoints with no restrictions continue to receive matching events.

Config changes: none
