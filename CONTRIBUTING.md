# Contributing

Contributions to `beacon` follow the shared organisation rules in [Sky-Rocket-Production/.github](https://github.com/Sky-Rocket-Production/.github/tree/main/docs).

## What a change has to be

- Secret-free: no bot token, API key, OAuth secret or signing key in the repository, a log or a test fixture.
- Bounded: one purpose, the gateway between a person and the organisation; no dashboard, notification or repository-admin features.
- Tested: changed behaviour comes with a focused `node --test` test.
- Documented: a schema or flow change updates `README.md` and `CHANGELOG.md`.
- Migrated: every schema change is a numbered D1 migration that runs from an empty database.

## How to contribute

1. Create a throwaway branch.
2. Run `npm ci`, `npm run check`, `npm test`.
3. Review the complete diff for secrets and unrelated files.
4. Open a pull request; do not push directly to the default branch.

## Commit conventions

Use the [shared commit conventions](https://github.com/Sky-Rocket-Production/.github/blob/main/docs/commit-release-conventions.md).
