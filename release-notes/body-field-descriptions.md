# Every CLI flag and API body field says what it takes

Sixty CLI flags read only "Body field <name>", and the same fields had no description in the OpenAPI document or the SDK types. Each now says what it is and what it accepts, for example `checkfu agents create --skills`. Channel `settings`, custom channel `options` and subscription `inputs` publish their key limits as `maxProperties`.

Config changes: none
