# Honor CLI wait deadlines during slow requests

The timeout for `checkfu run` now includes the prompt request. Check the Session’s runs before resubmitting a prompt after a timeout. Channel setup also stops waiting for the first message on time and keeps the configured channel.

Config changes: none
