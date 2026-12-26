# Python errors that say what to call

In the Python client, a method that does not exist is answered with the ones that do: `client.agents.get` says `agents has no get. It has: create, list, retrieve, ...`. `client.pages` on a method whose answer has no pages, such as `client.workspaces.members.list`, says so and names what the answer holds. A message refused because its `scheduled_for` is in the past or more than 30 days ahead now says that in the error's text.

Config changes: none
