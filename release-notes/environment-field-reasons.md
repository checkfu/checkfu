# A refused environment setting says what it takes

- A variable name in `config.env` that Checkfu keeps for itself, such as `CHECKFU_X`, or that is not a valid name, is refused with that reason. The same holds for every object whose keys follow a rule, such as `metadata`.
- A number as the value of a variable, or a plain list for `packages`, is refused with an example of the right shape: `{"PORT": "8080"}` and `{"apt": ["ripgrep"]}`.

The accepted values and the status codes do not change.

Config changes: none.
