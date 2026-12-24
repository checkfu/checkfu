# Finished runs no longer add up inside their Automation

An Automation forgets the start record of a finished run after 30 days. It kept one per run for as long as it existed, about half a million a year for a schedule that runs every minute. The runs themselves are kept as before. A start repeated with the same slot, such as a webhook delivered again, is recognized for those 30 days.

Config changes: none
