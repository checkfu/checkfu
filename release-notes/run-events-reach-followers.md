# Deliver a finished run's event to the automations that follow it

An automation that starts when another automation's run ends could miss that run if the event could not be handed over at that moment. The event is now sent again until it gets through. A follower still starts once for each run.

Config changes: none
