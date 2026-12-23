# Privacy

Stayember runs on your computer. The project has no server, no analytics and no account system, and its makers never receive your data.

## What is saved on your computer

Your chats, tasks, settings, API keys, sign-in tokens and the text read from attached files are saved in Stayember's data folder. See "Where things are saved" in the [README](README.md). Deleting a chat deletes what was read from its files. Disconnecting an account deletes its saved key or sign-in.

If you sign in with ChatGPT, your email address and plan details may be saved there too, to show which account is connected.

## What leaves your computer

- **Your messages and what was read from attached files** go to the AI service that answers. When one runs out, the next service in your list gets the same conversation. Each service handles it under its own privacy policy:
  - ChatGPT and OpenAI
  - Claude and Anthropic
  - Gemini (Google may use messages on its free tier to improve its products)
  - Z.ai, Groq and OpenRouter, which passes messages on to the company running the model
  - Pollinations, only if you turn on the free online model
- **Naming a new chat** sends the start of your first message and of its reply once more to the service that wrote the reply, never to another one.
- **Files in a folder you work in from the terminal**: whatever the model opens or finds there, and the output of commands you allow, goes to the same services. Files that usually hold keys ask first. Stayember keeps the steps in its data folder so you can carry on later. When a backup changes a file, a copy of the file as it was stays there too, until that work is checked, kept or undone.
- **Claude Code sessions**: only when you use `stayember pickup`, Stayember reads the sessions Claude Code saved for that folder. Of the others it looks only at which folder they belong to. The one you choose goes to the same services, after you say yes. Pictures, the text of files that usually hold keys, and keys it recognises are left out. Your Claude sign-in isn't read.
- **The model on this computer** sends nothing out.
- **Downloads** come from npm, GitHub and Ollama when a feature needs them. Those sites see your internet address, as with any download.

To keep something private, use the model on this computer.
