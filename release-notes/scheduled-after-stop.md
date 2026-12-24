# Scheduled messages start a turn after a refusal or a spend stop

A scheduled message that comes due now starts a turn whatever ended the last one, as a message sent directly does. After a refusal or a spend stop it was added to the conversation and then waited, with no error, until another message arrived. The new turn still checks the spend limits, so on a session that is out of budget it ends with `budget_reached`.

Config changes: none
