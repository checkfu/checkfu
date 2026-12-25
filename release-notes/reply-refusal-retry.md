# A chat reply refused before it was sent is sent again

When a channel's credential cannot be used at the moment a reply is sent, for example because its connection check got no answer, the reply was reported as `reply_unconfirmed` and dropped, although nothing had been sent. Such a reply is now tried again like one the vendor put off, and is reported as `reply_unavailable` if it still cannot be sent.

Config changes: none
