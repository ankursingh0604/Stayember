# Security

Stayember keeps API keys and sign-in tokens on the user's computer, so please report security problems privately.

Use **Report a vulnerability** on this repository's Security tab. Please don't open a public issue. Never include a real key, token or data file in a report.

## What Stayember does to stay safe

- It listens on `127.0.0.1` only, so other computers can't reach it.
- It refuses requests that come from other websites or use another host name.
- Other apps need the key made for your computer to use the `/v1` address.
- Formatted replies can't run HTML, load remote pictures or use links other than http, https and mailto.
- Attached files are read in a separate process.

## What to know

- Keys and sign-in tokens are saved in `data.json` in Stayember's data folder. They are not encrypted. Anyone who can read your user account's files can read them.
- Only the latest version gets fixes.
