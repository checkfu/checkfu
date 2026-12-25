# A repeated event is answered with its run after a pause

A webhook or MCP event that is delivered again now gets the run it already started, also when the automation or the workspace was paused, or the automation archived, in between. Before, the answer said that the automation was paused, and the sender kept sending the event. An event that has no run yet is still refused while the automation is paused.

An MCP event subscription is renewed and cleaned up from its stored state. A timer that is still waiting on the server no longer holds that back.

Config changes: none.
