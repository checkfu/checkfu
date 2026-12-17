# `checkfu deploy --env-file` tells the deploy which file the stage reads its providers from

The deploy hands the env file you name to the deployment as `CHECKFU_DEPLOY_ENV_FILE`, so the stage's model providers are planned from that file and not from keys exported in your shell.

Config changes: none
