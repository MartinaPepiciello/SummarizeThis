# Summarize This

A small browser extension for Brave (or any Chromium browser) that writes a detailed, sectioned summary
of the article or YouTube video you're on, using Google Gemini's **free** tier.

It does nothing until you ask: click its toolbar icon or press **Alt+Shift+S**. The summary opens in a
side panel that stays open while you read.

## Install (one time, ~3 minutes)

1. **Load the extension**
   - Open `brave://extensions`
   - Turn on **Developer mode** (top right)
   - Click **Load unpacked** and choose this folder (`Summary`)
   - Pin it: click the puzzle-piece icon in the toolbar → pin **Summarize This**
2. **Get a free Gemini API key**
   - Go to <https://aistudio.google.com/apikey>, sign in with a Google account, click **Create API key**
   - Click the extension icon → **Open settings** → paste the key → **Save**

## Updating after changes

The extension runs straight from this folder, so after the files change:

1. Open `brave://extensions`
2. On the **Summarize This** card, click the circular **reload** arrow
3. Click the toolbar icon again (reloading closes the side panel)

No need to remove and re-add it, and your API key and settings are kept. (Removing the extension
*would* delete the saved key.) The version number on the card tells you which version is loaded.

## Troubleshooting

- While a summary runs, the panel shows each step with a timer, and **Progress details** lists everything
  that happened (page reading, transcript, model, timings). **Copy details** copies it for sharing.
- Google's free models get congested: some refuse with "high demand" (HTTP 503), others accept the request and
  stay silent for minutes. A healthy model starts replying within a few seconds, so a model that sends nothing
  for 20s is skipped and the next one tried. It tries 2 strong Flash models first, then alternates with lighter
  Flash-Lite models, which usually still answer when the big ones are busy (the panel says when a Lite model was
  used). A model that failed is tried last for a while: 10 min if overloaded, 24 h if your key can't use it.
- If all fail, the error says why (overload vs. free-tier limits vs. other errors).
- **Live test from a terminal** (developer tool): save your key once in `%USERPROFILE%\.gemini-key`, then
  `node dev/live-test.mjs` (add `--long`, `--youtube <url> --show`, or `--models a,b`). It times each model and,
  with `--show`, prints the summaries so you can compare models.
- **Settings → Test Gemini connection** sends a tiny test to your top 3 models and reports how quickly each one
  connects, thinks and writes, plus the log of the last summary attempt. **Copy report** to share it.
  The report shows only the last 4 characters of your API key.

## Use

- On any article or YouTube video: click the icon (or **Alt+Shift+S**).
- **↻** re-summarizes; **⧉** copies the summary as Markdown; **⚙** settings.
- On videos, the timestamps in section headings are clickable and jump the video there.
- **Read aloud** (above the summary): natural Gemini voices on the free tier (about 4 requests per summary; the
  first part starts after ~10s, the rest is prepared while it plays), or the browser's built-in voices. Pick the
  voice in Settings; change the speed any time. If the natural voices fail or hit their limit, reading
  continues with the built-in voice.
- Each tab has **its own panel**: summarize several pages in parallel, and close one with **✕** (top right)
  without affecting the others. Switching tabs hides/shows each tab's panel. Summaries you already made are
  remembered until you close the browser. If a panel gets unloaded mid-summary, it restarts when you return.
- **Settings → Usage & limits** links to your real limits and usage in Google AI Studio
  (<https://ai.dev/rate-limit>).
- Choosing a fixed model in Settings: it is tried first, and if it fails the extension falls back to the
  automatic order.
- Change the shortcut at `brave://extensions/shortcuts`.

## What it does

- **Articles / any page**: finds the main text, ignores navigation and boilerplate, and pulls comment
  sections out separately. Comments get their own "What commenters say" section only when they're worth it.
  Discussion pages (Hacker News, Reddit, forums) are summarized as discussions.
- **YouTube**: reads the transcript through YouTube's own transcript feature (with fallbacks), plus chapters,
  description and the top comments. If a video has no transcript and is under 45 minutes, Gemini watches it directly.
- **Length**: scales with the source (roughly 25–30% for short pieces, ~10% for long ones), covers every point,
  skips filler, ads and repetition. Never a TL;DR; it starts straight with the sections.

## Good to know

- **Privacy**: the page text is sent to Google's Gemini API. On the free tier Google may use it to improve its
  products, so don't summarize confidential pages.
- **Free-tier limits**: if you hit Gemini's per-minute or daily limit, the extension automatically tries the next
  free model; otherwise wait a bit. The model is picked automatically (best free "Flash" model for your key) and
  can be changed in settings.
- **Can't read**: `brave://` pages, the extension store, and PDFs opened in the browser's PDF viewer.
- YouTube changes its internals from time to time. If transcripts stop working, that's the part to fix
  (`lib/extractors.js`). Extraction notes are logged in the panel's console (right-click the panel → Inspect).

## Files

| File | What it does |
| --- | --- |
| `manifest.json` | Extension definition, permissions, shortcut |
| `background.js` | Opens the side panel when you click the icon |
| `sidepanel.html/.css/.js` | The panel UI and the summarize flow |
| `lib/extractors.js` | Code injected into the page to read article text, comments, YouTube transcripts |
| `lib/prompt.js` | The instructions given to Gemini (edit here to change summary style) |
| `lib/gemini.js` | Gemini API calls and model selection |
| `lib/markdown.js` | Safe Markdown → HTML for the panel |
| `lib/tts.js` | Read aloud (Gemini speech models + browser voices) |
| `dev/live-test.mjs`, `dev/tts-test.mjs` | Terminal tools to test models live with your key (not part of the extension) |
| `dev/make-icons.ps1` | Redraws the clipboard icons in `icons/` (`powershell -File dev/make-icons.ps1 -OutDir icons`) |
