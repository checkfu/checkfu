# Dashboard sign-in is limited per address

The dashboard passed every key someone typed to the API with no limit on attempts. One address may now try 10 times in 10
seconds. Past that the dashboard answers 429 with `retry-after`, and says to wait before trying again. A right key is
refused as well during that time, so an attempt past the limit says nothing about the key.

Config changes: none.
