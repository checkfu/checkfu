# The CLI names the base URL when an answer is not a Checkfu answer

When a CLI command gets a successful answer that does not decode, for example a page that answers `200 ok`, it now says `<base URL> did not answer like a Checkfu API (...). Check the URL, including its path, and that this CLI is as new as the deployment.` It used to print only `Response validation failed: Expected a valid JSON string`. The exit code is still 1.

Config changes: none.
