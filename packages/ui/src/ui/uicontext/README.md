# UiContext dashboard source

The Checkfu UI package uses the compact dashboard item published by UiContext at commit `4d31733655306170694a7524b7566782a8272c10`.

Run the installer from `packages/ui` to refresh the copy.

```sh
npx shadcn@latest add checkfu/uicontext/compact-dashboard#4d31733655306170694a7524b7566782a8272c10
```

Use the workspace catalog entry for `effect` in `package.json` and the lockfile after installing. The registry pin already matches the resolved catalog version. Effect UI routes use the source through the package exports. The React adapters use the same StyleX recipes, and the application owns branding, routes, and services.
