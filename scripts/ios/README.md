# Local iOS apps

From the repository root (`open-debug-app.sh --help` lists all options):

```sh
bun run ios:debug -- --device-only --no-logs   # regular Debug app
bun run ios:dev -- --device-only --no-logs     # Inline-Dev
```

- **Inline-Dev** builds the working tree with the release-based `DevBuild` configuration,
  `DEBUG_BUILD` diagnostics and the production API. It installs beside Inline and Inline
  Debug as `chat.inline.InlineIOS.devbuild`.
- Its `devbuild` profile keeps auth, database encryption keys and the local database
  separate from the other apps (the share extension shares the profile). Sign in with your
  real account to sync.
- No push notifications in DevBuild (production push targets the regular bundle ID).
- First build needs an Xcode account that can provision the new app and extension IDs for
  the Inline team; DevBuild runs pass `-allowProvisioningUpdates`.

Options: `--device <hardware-UDID>`, `--select` / `--list` (choose devices), `--no-build`
(reuse the last build), `--no-launch` (build only), `--no-logs` (logs stream by default),
`--allow-simulator` (physical devices are the default).
