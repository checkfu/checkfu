# Catch unsupported TypeScript SDK deadlines before connecting

The Promise client rejects a finite request or stream timeout above 2,147,483,647 milliseconds. Longer delays can otherwise overflow the runtime timer and expire almost immediately. Use a shorter deadline or set the request timeout to `null` to disable it.

Config changes: none
