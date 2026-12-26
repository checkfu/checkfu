# A saved workspace keeps every branch of its repositories

A save of the workspace leaves out dependency folders by their name: `node_modules`, `.venv`, `target`, `.next` and `__pycache__`. Inside a `.git` folder that rule no longer applies, so a branch such as `target/fix`, its log, and a submodule with such a name are saved and restored with the rest of the repository.

The rule is part of the machine image. A machine that already runs keeps the old one until the session starts its next machine.

Config changes: none.
