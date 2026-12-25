# A refused model key says which key it was

When a model provider answers `401` or `403`, the session's error now ends with where the key came from: the saved provider credential, by its ID, with how to replace its key, or the deployment, whose operator has to replace it. The provider's own words stay in front, and the error type is unchanged.

Config changes: none
