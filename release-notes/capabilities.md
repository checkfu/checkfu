# Ask a deployment what it can do

`GET /v1/capabilities` answers the names of what a deployment can do, the commit it was built from, and the limits a client must keep to. A deployment that has the browser or channels switched off leaves those names out. Clients had to read the whole OpenAPI document, which cannot say what is switched on.

`checkfu capabilities retrieve` and `client.capabilities.retrieve()` call it.

Config changes: none
