# beacon

The single gateway between people and Sky-Rocket Production: sign in with GitHub, manage your own model endpoint and use it from the private Telegram bot, plus request wallet changes for `vault`.

Profiles: **Automation or CI**; **Data or media collection**. See the [shared repository rules](https://github.com/Sky-Rocket-Production/.github/tree/main/docs).

## What it does

- **Identity**: GitHub OAuth, a 24-hour session and the roles `owner`, `member` and `guest`.
- **Personal model endpoints**: add, edit, activate and delete your own OpenAI-compatible endpoint and API key in the web key page. Keys are encrypted at rest and never returned or logged.
- **Telegram bot**: private chats only, no command menu. Inline buttons walk through `Start -> GitHub login -> Role -> Model -> Ready`; normal chat goes to that person's active endpoint and never falls back.
- **Wallet requests**: a signed-in owner asks the bot to add or remove a `vault` wallet; the Worker opens a pull request and merging it is the approval.

It is not a dashboard, notification service, repository admin tool, group bot or shared API key pool.

## Contributing

Read [`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

[MIT](LICENSE)
