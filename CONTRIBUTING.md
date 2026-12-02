# Contributing

Thanks for helping improve Cuebook CLI.

1. Open an issue for user-facing behavior or protocol changes.
2. Fork the repository and create a focused branch.
3. Run `npm ci` and `npm run check` before opening a pull request.
4. Do not commit access tokens, user data, mutable market snapshots, or generated
   research output.

Changes that add or invoke state-modifying commands must fail closed (`exit 10`),
require explicit `--yes` confirmation, and never auto-retry on network errors.
