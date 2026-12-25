# Token answers that leave fields out

A connection now accepts a token answer that states no lifetime, writes an unused field as `null`, leaves out the token type, or writes the lifetime as text. This holds for client-credential and signed-request tokens, for sign-ins from the dashboard and the connect page, and for every renewal. A token without a stated lifetime is renewed when the service refuses it; one earned with client credentials is earned again after five minutes.

Config changes: none
