# The SDK checks headers before it sends a request

The SDK checks the API key and header values before it sends a request, and names the header it cannot send. This holds for the Promise and the Effect client, for a key function and for `defaultHeaders`.

Breaking: such a call fails with `CheckfuConfigError` and is not retried, where it failed with `APIConnectionError`. In the Effect client, the `cause` of an `APIConnectionError` is the network's own error, as in the Promise client, where it was an `HttpClientError`.

Config changes: none.
