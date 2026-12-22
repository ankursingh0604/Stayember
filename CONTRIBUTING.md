# Contributing

Bug reports and pull requests are welcome.

## Set up

You need Node.js 22 or newer.

```
npm install
npm start      # opens on http://127.0.0.1:3220
npm test       # fake models, so no keys or network needed
```

To keep your own chats out of the way while you work, use a separate data folder and port:

```
STAYEMBER_DATA_DIR=/tmp/stayember-dev STAYEMBER_PORT=3299 npm start
```

## Before you open a pull request

- Add or update a test for what you changed, and run `npm test`.
- Keep the text on screen short and plain, with no full stop at the end of headings, labels and hints.
- Never put a real key, sign-in, chat or data file in an issue, a test or a commit.
- Don't add ways to share a plan between people, use several accounts to get around a limit, or give other apps access to a ChatGPT or Claude plan. The providers' terms forbid it.

## Licence of contributions

Stayember is under the GNU Affero General Public License, version 3 or later. By opening a pull request you confirm that you wrote the change or have the right to submit it, and that:

1. it can be shared under that licence, and
2. the project owner may also offer it under other licence terms, including in a paid version.

You keep the copyright in your work. The second point lets the project fund itself. If you don't agree with it, say so in the pull request before it's merged.
