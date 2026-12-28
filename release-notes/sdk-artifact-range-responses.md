# Download Artifact ranges and honor cache validators

TypeScript Artifact downloads return the requested bytes on 206 and an empty body on 304. A partial response for a different byte range now fails.

Config changes: none
