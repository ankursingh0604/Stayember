# Stayember

Stayember is a chat app for your computer that keeps working when your AI plan runs out. It uses your own ChatGPT, Claude or Gemini account. When that account hits its limit, a free backup model finishes the same reply, and Stayember switches back when your limit resets.

![Connecting a ChatGPT account in Stayember, then working in a terminal: ChatGPT runs out of usage in the middle of a sentence, and Gemini finishes the same change and its test](docs/demo.gif)

*Recorded in the real app with a made-up account, stand-in models and a simulated limit.*

- **Chat that carries on.** If a model stops halfway through a reply, the next one continues from the last word.
- **Background tasks.** Hand over a whole job, such as "research these laptops and write a comparison". Stayember plans it, works through the steps and saves after each one. If every model is out, it waits and continues by itself.
- **Reads almost any file.** PDF, Word, Excel, PowerPoint, photos, scans, audio, video, email, archives and code. Files are read on your computer first.
- **Free backups.** Gemini, GLM, GPT-OSS and OpenRouter's free models on your own free accounts, or a model that runs on your computer and works offline.
- **Chats that name themselves.** A new chat gets a short topic name after its first reply. API keys billed per use are never spent on this.
- **Your old chats.** Import a ChatGPT or Claude export and carry on any conversation.
- **Works in your folders.** Type `stayember` in a project folder and say what you want done. It reads, edits and runs commands there, and asks before every change.
- **Private by design.** No server, no analytics. See [PRIVACY.md](PRIVACY.md).

The same thing works in a chat window in your browser:

![Stayember's chat screen](docs/chat.png)

Stayember is an independent project. It isn't affiliated with, endorsed by or sponsored by OpenAI, Anthropic, Google or any other company named here.

## Install it

On Windows 10 or 11, open PowerShell and paste this line:

```
irm https://github.com/ankursingh0604/Stayember/releases/latest/download/install.ps1 | iex
```

On a Mac or Linux, open Terminal and paste this line:

```
curl -fsSL https://github.com/ankursingh0604/Stayember/releases/latest/download/install.sh | sh
```

Stayember opens by itself when it's done. You don't need Node.js or admin rights. After that, open it from the Start menu on Windows, the app menu on Linux, or with `stayember app` in a new terminal window.

| To | Type |
| --- | --- |
| Open the app | `stayember app` |
| Work on the files in a folder | `stayember` in that folder |
| Chat in the terminal | `stayember chat` |
| Get the newest version | `stayember update` |
| Remove it (your chats are kept) | `stayember uninstall` |

It installs into `%LOCALAPPDATA%\Programs\Stayember` on Windows and `~/.local/share/stayember` on Mac and Linux, with its own copy of Node.js from nodejs.org and its packages from npm. ffmpeg (about 80 MB) is downloaded the first time you attach an audio or video file. Linux needs glibc 2.28 or newer, so Alpine isn't supported.

### From the source code

With [Node.js](https://nodejs.org) 22 or newer, on Windows, Mac or Linux:

```
git clone https://github.com/ankursingh0604/Stayember.git
cd Stayember
npm install
npm start
```

On Windows you can double-click `start-stayember.cmd` instead. Then open http://127.0.0.1:3220.

Use `127.0.0.1`, not `localhost`, because ChatGPT sign-in only returns to `127.0.0.1`. Tasks run only while Stayember and your computer are on. Unfinished ones resume when you start it again.

The setup guide opens the first time. Pick up to 3 models, connect the accounts they need, and test them. Open it again any time with **Setup**.

## Accounts it can use

| Account | How you connect | Cost |
| --- | --- | --- |
| ChatGPT | OpenAI's "Sign in with ChatGPT". Needs a Plus or Pro plan | Uses your plan's limits |
| Claude plan | Your own installed Claude Code app, signed in by you | Uses your plan's limits |
| Claude API | Your own API key | Anthropic bills you per use |
| Gemini | Sign in with your Google account and copy one key | Has a free tier |
| GLM (Z.ai), GPT-OSS (Groq) | Your own free key | Free |
| OpenRouter | One click to authorize | Only its free models are used |
| Free online model (Pollinations) | Turn it on, no account | Free, often busy |
| Model on this computer (Ollama) | One click on Windows. On Mac or Linux, install Ollama first | Free, a 1 to 3 GB download |

**Claude plans.** Stayember runs the official, unmodified Claude Code app and starts its own sign-in, so Stayember never sees your password or token. In chats and tasks it gives Claude Code only web search and web fetch, so it can't touch your files. When you work in a folder from the terminal, Claude Code uses its own tools and Stayember asks you before each change or command. Please read [Anthropic's rules](https://code.claude.com/docs/en/legal-and-compliance) before you build a product on this.

**ChatGPT plans.** OpenAI lets only [Plus and Pro plans](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites) be used in other apps, so a Free or Go account can't connect here. Stayember uses OpenAI's route for [open-source and locally run apps](https://developers.openai.com/siwc/token-sharing-open-source). Hosting it for other people, or charging for it, needs OpenAI's approval.

**Google.** Messages on Gemini's free tier may be used to improve Google's products, and Google sets age and region limits. A Google AI Pro or Ultra plan can't be used here: Google opens that only to [apps it has approved](https://aistudio.google.com/docs/google-ai-plan-in-other-apps), and Stayember never borrows another app's Google sign-in.

## How switching works

1. Every message goes to your main model first.
2. If it is out of usage, signed out or down, the same message goes to backup 1, then backup 2. Words already written are kept.
3. Stayember tries the main model again at its reset time, if the service gives one, or every 30 minutes.
4. A backup that hits its own limit rests for 60 minutes.
5. The chat shows which model answered, and the switch log lists every change.

Each service's limits still apply. Stayember uses one account per service, yours, and isn't a way around a limit.

## Attaching files

Use the paperclip, drop files on the chat, or paste them. In the terminal, use `/file` or `--file`.

| Files | What is read |
| --- | --- |
| PDF | Text, form fields and comments, with OCR for scans |
| Word, PowerPoint, Excel, OpenDocument, RTF, EPUB, Numbers | Text, tables, notes, comments, formulas and pictures |
| Pictures, including HEIC, TIFF, PSD and SVG | Shown to models that can see, plus any text in them (English and Hindi) |
| Audio and video | Speech with times, and up to 12 still pictures from a video |
| Archives (zip, tar.gz, 7z, rar, iso) | Up to 500 readable files inside |
| Email, SQLite, Parquet, notebooks, code and text | Everything, including email attachments |

Click a file in a sent message to see exactly what was read and what was missed. Long files are read in parts, up to 24 per question. The first recording downloads a speech model once (about 640 MB). OCR and speech can make mistakes.

## Terminal

The installers add this command. If you run Stayember from the source code, run `install-stayember-command.cmd` once on Windows, or `npm link` in this folder elsewhere.

```
stayember                          work in the folder you are in
stayember "fix the login page"     the same, starting with that request
stayember -c                       carry on with your latest work in this folder
stayember chat                     chat without touching files
stayember ask "question"           one reply, then exit
stayember task "goal"              start a background task and follow it
stayember tasks                    list tasks
stayember connect <account>        chatgpt, claude, gemini, claude-api, glm, gpt-oss, openrouter, free, local
stayember status                   which model is in use and what is resting
stayember models | use | import | app | stop
```

### Working in a folder

Go to a project folder, type `stayember` and say what you want done.

- **You approve everything.** Each change is shown as a diff and each command in full. Answer `y`, `n`, or type what to do instead. `a` stops it asking about file changes for this session. Commands always ask, unless you chose `a` for that exact command.
- **Changes stay in the folder.** Files outside it can't be edited, and reading them asks first. A command you approve can do anything you could do yourself, so read it before you say yes.
- **It carries on.** If your main model runs out half way, a backup gets the steps done so far and continues. If every model is out, the work waits in the open window and resumes by itself.
- **`/undo`** puts back the files the last request changed, until Stayember restarts. It can't undo what a command did.
- **Project notes.** `STAYEMBER.md`, `AGENTS.md` or `CLAUDE.md` in the folder is read at the start.

What the model reads is sent to the service that runs it, including your backups. Files that usually hold keys, such as `.env`, ask first. Small free models make more mistakes than your main one, so check their changes. The free online model is too limited for this and isn't used. Claude plans need Claude Code 2.1.300 or newer.

## Use it from other apps

Apps with an "OpenAI-compatible" setting, such as Cline, Continue, OpenCode or Open WebUI, can use Stayember's free models, API keys and local model with the same switching:

- Base URL: `http://127.0.0.1:3220/v1`
- API key: shown under **Models**
- Model: `stayember`

ChatGPT and Claude plans are never used for these requests, because the providers only allow a plan inside the app you signed in to. The `X-Stayember-Model` header says which model answered.

## Where things are saved

| | Windows | Mac and Linux |
| --- | --- | --- |
| Chats, settings, keys | `%LOCALAPPDATA%\Stayember\data.json` | `~/.stayember/data.json` |
| Finished tasks | the `tasks` folder beside it | the `tasks` folder beside it |

Set `STAYEMBER_DATA_DIR` to use another folder. The data file holds your keys and sign-in tokens and isn't encrypted, so keep it private.

## Known limits

- The tests use fake models. Not every service has been tried live with every plan.
- Sign in with ChatGPT is a preview and may change.
- When a model fails halfway through a streamed reply to another app, that reply ends with an error and the app has to try again.
- Password-protected files must be unlocked first.
- Imported chats keep only their text.
- Tasks do text work. They can't run code.

## For developers

Plain Node.js, no build step. `npm test` runs the tests without keys or a network.

- `src/engine.js`: the switching engine every request goes through
- `src/tasks.js`: background tasks
- `src/work/`: working in a folder, its file tools and the questions it asks
- `src/server.js`: the local web server, app API and `/v1` address
- `src/providers/`: one file per service
- `src/files/`: file readers
- `bin/stayember.js`: the terminal command
- `public/`: the screen
- `installer/`: the install command, update and uninstall

**Making a release.** `installer/config.json` holds the app name, the GitHub repository and the Node.js version. Set the version in `package.json` and `package-lock.json`, push it, then push a tag such as `v0.14.0`. GitHub runs the tests, makes the install files with `npm run package` and publishes them, and `stayember update` picks them up from there.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## Licence

[MIT](LICENSE). You can use, change, share and sell it, as long as you keep the copyright notice. Versions up to 0.13.1 were released under the AGPL.

Other software it uses keeps its own licence, listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
