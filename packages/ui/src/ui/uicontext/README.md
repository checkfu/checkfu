# UiContext dashboard source

The Checkfu UI package uses the compact dashboard item published by UiContext at commit `5aefb7fc4ba918367f730a9c4cd59091c9bcd212`.

Run the installer from `packages/ui` to refresh the copy.

```sh
npx shadcn@latest add checkfu/uicontext/compact-dashboard#5aefb7fc4ba918367f730a9c4cd59091c9bcd212
```

Use the workspace catalog entry for `effect` in `package.json` and the lockfile after installing. The registry pin already matches the resolved catalog version. Effect UI routes use the source through the package exports. The React adapters use the same StyleX recipes, and the application owns branding, routes, and services.
