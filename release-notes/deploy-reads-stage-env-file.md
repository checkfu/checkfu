# A deploy plans its model providers from the stage's env file alone

When a deploy is told which env file to use (`CHECKFU_DEPLOY_ENV_FILE`, which `checkfu deploy --env-file` sets), the API Worker's list of configured providers is read from that file only. A provider key exported in the shell that runs the deploy no longer adds a provider the stage does not have. With no env file named, the list is read as before.

Config changes: none
