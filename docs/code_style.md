# Code Style

## UI

We use [Biome](https://biomejs.dev) for both linting and formatting JS/JSX and CSS under
`ui/` and `tests/ui/`. To run the linter, use `pnpm lint` (or `pnpm lint --write` to auto-fix).
See [Validating JavaScript](testing.md#validating-javascript) for more details.

To check formatting run `pnpm format:check`, or to apply formatting fixes run `pnpm format`.
`pnpm check` runs both the linter and the formatter checks.

We recommend that you
[add Biome to your editor/IDE](https://biomejs.dev/guides/editors/first-party-extensions/)
and enable "format on save" for the most seamless development workflow.

Imports in JS/JSX must be ordered like so (with newlines between each group):

1. external modules (eg `'react'`)
2. modules from a parent directory (eg `'../foo'`)
3. "sibling" modules from the same or a sibling's directory (eg `'./bar'` or './bar/baz')

For CSS, we use [react-bootstrap](https://react-bootstrap.github.io/) and Bootstrap 5's utility
classes as much as possible before adding custom CSS to a style sheet. Any custom style that can be
made reusable should be named generically and stored in the `ui/css/treeherder-custom-styles.css` file.
