# A machine that cannot start says why

A turn whose machine could not start while its repositories were being cloned, such as on a self-hosted runner whose `docker run` fails, ended with `session.error` `harness_unavailable` ("The agent runtime could not be reached."). After the same retries as before, it now ends with `session.error` of type `machine_unavailable`. Its message keeps the platform's reason, for example "The self-hosted runner could not start the machine: ... pull access denied ...". The next turn tries again. A bash call whose machine cannot start already returned that reason in its tool result; the text now says "self-hosted runner".

Config changes: none.
