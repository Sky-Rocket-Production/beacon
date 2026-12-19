# Security Policy

## Supported versions

Only the default branch is supported while `beacon` is under initial development.

## Reporting a vulnerability

Do not open a public issue for a vulnerability. Use GitHub's private **Security -> Report a vulnerability** channel for this repository. Expect an initial response within 7 days.

## What counts as a vulnerability here

- Exposure of a Telegram token, GitHub App key, OAuth secret, signing key or a person's model API key in the repository, a response or logs.
- A request that acts for another person, bypasses the role check or accepts unverified Telegram `initData`.
- A model endpoint URL that reaches a private or internal address (SSRF).
- A chat path that falls back to another provider or key.

## Do not commit secrets

Use repository secrets for CI and Worker secrets for runtime. Revoke any exposed secret immediately, then report the incident privately.
