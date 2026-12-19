# `checkfu apply` keeps an unchanged automation unchanged when a file it uses is blocked

When a remote edit blocked an environment, memory store or vault, `checkfu apply --dry-run` showed the automation that refers to it as an `update` from ids to file paths. The reference now resolves to the recorded id, so the automation stays `unchanged`; an automation whose agent is blocked is `blocked` with "Depends on <file>, which is blocked."

Config changes: none
