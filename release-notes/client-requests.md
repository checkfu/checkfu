# Check recorded client requests on every release

The release tests now check recorded request shapes against the API. Local handler tests also cover channel setup. A team installation that listens to one sender uses `senders` with a listed ID. Adding `space` to that installation fails with an invalid request.

Config changes: none.
