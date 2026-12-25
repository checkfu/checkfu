# The TypeScript SDK's error for a bad `apiKey` function answer names the answer's type

When an `apiKey` function returns something other than a non-empty string, the request fails with an `APIConnectionError` whose `cause` is a `TypeError` such as "The apiKey function returned a value of type object. Return the API key as a non-empty string." The error does not hold the returned value, so an object with the key inside is not printed with the error or written to a log.

Config changes: none
