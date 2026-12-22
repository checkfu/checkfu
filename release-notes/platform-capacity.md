# Platform event replay after a capacity refusal

When an automation has no available run slots, Checkfu now leaves the event eligible for replay. Concurrent deliveries and retries after admission share one run.

Config changes: none
