# Summarize This

A free extension for **Chrome, Edge, Brave and other Chromium browsers** that writes a detailed, sectioned summary
of the article, PDF or YouTube video you're on, using Google Gemini's free tier. Click its icon (or press
**Alt+Shift+S**) and the summary opens in a side panel. It can also summarize selected text or a link without
opening it, and read the summary aloud with music-player controls.

There's also a [phone version](#on-your-phone) you can host for free on Cloudflare.

## Install

1. **Download**: get `summarize-this-<version>.zip` from the
   [latest release](https://github.com/MartinaPepiciello/SummarizeThis/releases/latest), unzip it, and keep the
   folder somewhere permanent (the browser runs the extension from it).
2. **Load it**: open your browser's extensions page (`chrome://extensions`, `edge://extensions`, `brave://extensions`…),
   turn on **Developer mode**, click **Load unpacked**, and pick the folder that contains `manifest.json`.
   Pin the clipboard icon from the puzzle-piece menu.
3. **Get a free key**: at <https://aistudio.google.com/apikey>, click **Create API key**. No billing needed, so
   you can't be charged.
4. **Add the key**: click the icon on any page → **Open settings** → paste the key → **Save**. Then click **↻**.

## Updating

The panel tells you when a new version is out. To update, download the zip from the
[latest release](https://github.com/MartinaPepiciello/SummarizeThis/releases/latest) and replace the files in the
same folder (or run `git pull` there), then click the reload arrow on the extension's card on your extensions page.
Don't remove the extension to update it: that deletes your saved key and history.

## How to use it

- Click the icon on any article, PDF or YouTube video. **↻** summarizes again, **⧉** copies the summary (it pastes
  with its formatting into documents and email, and as Markdown into plain-text boxes), **⚙** opens settings,
  **✕** closes the panel.
- **Right-click** selected text → **Summarize selection**, or a link → **Summarize link** (the page is read in the
  background, so you don't have to open it). This also helps on pages it can't read on its own.
- **Make it shorter / More detail** under a summary writes it again at the other length.
- On videos, timestamps in the headings jump the video to that point.
- **Read aloud** works like a music player: play/pause, back and forward 10 seconds, a bar you can drag, and any
  speed. It uses natural Gemini voices (about 4 free requests per summary) or your browser's built-in voices; if the
  natural voices fail, reading carries on from the same spot with the built-in one.
- **Recent summaries** are listed when the panel has nothing to show; they're kept on your computer (the last 50).
- Each tab has **its own panel**, so you can summarize several pages at once.
- **Settings**:
  - **Model**: leave it on *Automatic* (see below).
  - **Length**: *Detailed* (every key point, in sections) or *Brief* (just the main points).
  - **Summarize comments**: turns the separate comments section on or off. Discussion pages (Reddit, Hacker
    News, forums) always include their comments.
  - **Summary instructions**: the prompt that tells Gemini how to summarize. Edit it for shorter summaries,
    another structure or another language; **Reset to default** brings back the original.
  - **Usage & limits**: links to your real limits and usage in Google AI Studio.
  - To change the shortcut, open your extensions page followed by `/shortcuts`.

### How Automatic picks a model

Google's free models vary a lot: some answer in a second, others stay silent for a minute or are switched off
without notice. Automatic learns this as you go, so you don't have to pick a model yourself:

- It starts with the best model that has **recently answered quickly** for your key.
- If that model hasn't started writing after a few seconds, a **backup starts in parallel** (usually a fast
  Flash-Lite model), and whichever writes first is used. You never wait for a silent model to time out.
- If a model **breaks off mid-answer** (for example "high demand"), its half-finished summary is thrown away and
  the next model writes it from the start, so you never end up with an incomplete summary.
- Models that fail are **set aside** for a while (longer each time; until the next day after a daily limit), and
  models that are gone are skipped for a week.
- After a summary, it **quietly re-checks** a couple of better models with a tiny request, so it moves back to them
  when they recover, and picks up new models as Google releases them.

**Settings → Check all models now** tests every model at once (about 10 free requests) and updates the choice
straight away. If you pick a specific model instead, it's still backed up the same way.

## What it does

- **Articles**: finds the main text, skips navigation and boilerplate, and pulls comments out separately. They get
  their own "What commenters say" section only when they add something.
- **YouTube**: reads the transcript, chapters, description and top comments. If a video has no transcript and is
  under 45 minutes, Gemini watches it directly.
- **PDFs** (up to 14 MB): the file goes to Gemini as it is, so it reads tables and figures too.
- **Length**: *Detailed* scales with the source (about 25–30% for short pieces, about 10% for long ones), covers
  every point and skips filler. *Brief* is about a third of that. No TL;DR: it starts straight with the sections.
  Maths is written as plain text, never as LaTeX code.

## On your phone

The `web/` folder is the same app for phones: paste or **share** a link (or some text) into it and get the same
summaries, with your instructions, Automatic model choice, PDFs, Brief/Detailed, read aloud (with lock-screen
controls; the natural voices keep playing with the screen off) and a history of recent summaries. The Back button moves between screens, and a summary that was cut off
while the app was in the background starts again when you come back. The phone
calls Gemini with your key, and a small Cloudflare worker reads pages and YouTube transcripts for it (phones can't
read other websites directly). The worker only answers requests that carry a working Gemini key, which it checks
with Google and never stores.

**Using it**: open the app's address on your phone. The first screen links to Google AI Studio for a free key;
copy it there and paste it back in the app. Then install it: on **Android**, tap **Install** on the home screen (or
Chrome menu → *Add to Home screen*), and it appears in the share menu of YouTube and other apps. On **iPhone**, Safari → Share →
*Add to Home Screen*; the app's Settings explain a one-time Shortcut for sharing links into it.

**Hosting your own copy** (needs [Node.js](https://nodejs.org) 18+ and a free
[Cloudflare](https://dash.cloudflare.com/sign-up) account): in the `web` folder, run `npm install`, then
`npx wrangler login`, then `npm run deploy`. It prints the app's address (`https://summarize-this.<you>.workers.dev`).
Run `npm run deploy` again after changing the code.

Some sites turn away servers or need a login, so the app can't read them (Reddit and X, for example). For those, tap
**Paste the text instead**, copy the text in your browser, and paste it in.

## Troubleshooting

- **"Manifest file is missing or unreadable"**: you picked the wrong folder. Choose the one that directly contains
  `manifest.json`.
- **No side panel**: if your browser doesn't support side panels for extensions, the summary opens in a small window.
- **Slow or failed summary**: Google's free models are sometimes congested. The panel shows each step with a timer,
  and **Progress details** lists everything that happened, including when a backup model was started. If all models
  fail, the error says why (overload, free-tier limit, or something else). Daily limits reset at midnight Pacific
  time.
- **Check all models now** shows which models answer and how fast. **Copy report** copies it for sharing; it shows
  only the last 4 characters of your key.

## Good to know

- **Privacy**: the text of the page you summarize is sent to Google's Gemini API. On the free tier Google may use
  it to improve its products, so don't summarize confidential pages.
- **Pages it can't read**: the browser's own pages, extension stores, and local files. If a page gives almost no
  text, select the text, right-click it, and choose **Summarize selection**.
- YouTube changes its internals from time to time. If transcripts stop working, that's the part to fix
  (`lib/extractors.js`).

## For developers

| File | What it does |
| --- | --- |
| `manifest.json`, `background.js` | Extension definition; opens the side panel; right-click menu |
| `sidepanel.html/.css/.js` | The panel UI and the summarize flow |
| `lib/extractors.js` | Reads article text, comments and YouTube transcripts (in the page, or on the web app's worker) |
| `lib/prompt.js` | The instructions given to Gemini: the editable default style plus fixed rules for comments, videos and discussions |
| `lib/gemini.js` | Gemini API calls (streaming, model list, quick test requests) |
| `lib/models.js` | Automatic model choice: per-model records, backups, rests after failures, background re-checks |
| `lib/markdown.js` | Safe Markdown → HTML, and copying with formatting |
| `lib/tts.js`, `lib/player.js` | Read aloud (Gemini and built-in voices, as one seekable timeline) and the player controls |
| `lib/pdf.js` | Downloads PDFs for Gemini |
| `web/` | The phone app: `public/` (the app), `src/worker.js` (page reader), `scripts/build.mjs`. `npm run build` copies the shared `lib/` files into `public/lib/` |
| `dev/live-test.mjs`, `dev/tts-test.mjs` | Terminal tools to test models live with your key |
| `dev/make-icons.ps1` | Redraws the icons (`-OutDir icons`, or `-OutDir web/public/icons -Sizes 180,192,512`) |

**Live tests** (Node.js 18+, key in `~/.gemini-key`): `node dev/live-test.mjs` times each model (add `--long`,
`--youtube <url> --show`, or `--models a,b`). `--auto` runs the real Automatic choice, backups and learning
(`--fresh` starts with no records).
