# Summarize This

A free browser extension for **Chrome, Edge, Brave and other Chromium-based browsers** that writes a detailed,
sectioned summary of the article or YouTube video you're on, using Google Gemini's **free** tier.

It does nothing until you ask: click its toolbar icon (or press **Alt+Shift+S**) and the summary opens in a side
panel next to the page. It can also read the summary aloud.

## What you need

- A Chromium-based browser: Google Chrome, Microsoft Edge, Brave, Vivaldi, Opera, Arc, and so on
  (version 116 or newer). It does not work in Firefox or Safari.
- A Google account, to get a free Gemini API key. **No credit card or billing setup is needed.**

## Install (about 5 minutes)

The extension isn't in the Chrome Web Store, so you install it straight from this repository using your browser's
developer mode. That is the standard way to install an extension from its source code.

### Step 1: Download the code

1. At the top of this page, click the green **Code** button, then **Download ZIP**.
2. Unzip the file:
   - **Windows**: right-click the ZIP, choose **Extract All…**, then **Extract**.
   - **Mac**: double-click the ZIP.
3. Move the unzipped folder (called `SummarizeThis-main`) somewhere permanent, such as your Documents folder.
   The browser runs the extension from this folder, so **don't delete or move it later**.
4. Open the folder and check that you can see a file called `manifest.json`. If you instead see another folder
   inside it, use that inner folder (the one that contains `manifest.json`) in the next step.

> Using git instead? Run `git clone https://github.com/MartinaPepiciello/SummarizeThis.git` and use that folder.

### Step 2: Add it to your browser

1. Open your browser's extensions page by typing its address into the address bar:

   | Browser | Address |
   | --- | --- |
   | Google Chrome | `chrome://extensions` |
   | Microsoft Edge | `edge://extensions` |
   | Brave | `brave://extensions` |
   | Vivaldi | `vivaldi://extensions` |
   | Opera | `opera://extensions` |
   | Others | look for *Extensions* in the browser's menu |

2. Turn on **Developer mode**. It's a switch in the top-right corner of the page (in Edge, it's in the menu on
   the left).
3. Click **Load unpacked** (in some browsers: *Load unpacked extension*).
4. Select the folder from Step 1, the one that contains `manifest.json`, and confirm.
5. **Summarize This** now appears in your list of extensions.
6. Pin it to the toolbar: click the puzzle-piece icon next to the address bar, then the pin next to
   **Summarize This**. You'll see a clipboard icon in rainbow colours.

### Step 3: Get a free Gemini API key

1. Go to <https://aistudio.google.com/apikey> and sign in with your Google account.
2. Click **Create API key** (accept the terms if it's your first time), then copy the key.
3. That's it: there's no need to set up billing. Without billing, Google can't charge you anything; the free tier
   just has daily limits.

### Step 4: Add the key to the extension

1. Open any article or YouTube video and click the **Summarize This** icon. A side panel opens.
2. Click **Open settings** (or the ⚙ button at the top of the panel).
3. Paste your key into **Gemini API key** and click **Save**. You should see *"Saved. The key works."*
4. Click **Close**, then the **↻** button at the top of the panel to summarize the page.

Your key is saved only in your browser and is sent only to Google's Gemini API.

## Updating to a new version

1. Get the new code:
   - **If you downloaded the ZIP**: download the new ZIP, unzip it, and copy everything inside it into your
     existing extension folder, replacing the old files. Keep using the same folder: if you load a different
     folder, the browser treats it as a brand-new extension and you'll have to enter your key again.
   - **If you used git**: run `git pull` in the folder.
2. Open your browser's extensions page (see Step 2) and click the circular **reload** arrow on the
   **Summarize This** card.
3. Click the toolbar icon again (reloading closes the side panel).

Don't remove and re-add the extension to update it: removing it deletes your saved key and settings.
The version number on the extension's card tells you which version you have.

## How to use it

- On any article or YouTube video: click the icon (or press **Alt+Shift+S**).
- **↻** summarizes again; **⧉** copies the summary as Markdown; **⚙** opens settings; **✕** closes the panel.
- On videos, the timestamps in section headings are clickable and jump the video to that point.
- **Read aloud** (above the summary): natural Gemini voices on the free tier (about 4 requests per summary; the
  first part starts after about 10 seconds, and the rest is prepared while it plays), or your browser's built-in
  voices. Pick the voice in Settings, and change the speed at any time. If the natural voices fail or hit their
  limit, reading continues with the built-in voice.
- Each tab has **its own panel**: you can summarize several pages in parallel and close one panel without affecting
  the others. Summaries you've already made are remembered until you close the browser.
- **Settings → Usage & limits** links to your real limits and usage in Google AI Studio
  (<https://ai.dev/rate-limit>).
- **Settings → Model**: *Automatic* picks the best free model for your key. If you choose a specific model, it's
  tried first, and the extension falls back to the automatic order if it fails.
- To change the keyboard shortcut, go to your browser's extensions page followed by `/shortcuts`
  (for example `chrome://extensions/shortcuts`).

## What it does

- **Articles and other pages**: finds the main text, ignores navigation and boilerplate, and pulls comment sections
  out separately. Comments get their own "What commenters say" section only when they're worth it. Discussion
  pages (Hacker News, Reddit, forums) are summarized as discussions.
- **YouTube**: reads the transcript through YouTube's own transcript feature (with fallbacks), plus chapters,
  description and top comments. If a video has no transcript and is under 45 minutes, Gemini watches it directly.
- **Length**: scales with the source (roughly 25–30% for short pieces, about 10% for long ones), covers every point,
  and skips filler, ads and repetition. No TL;DR: it starts straight with the sections.

## Troubleshooting

- **"Manifest file is missing or unreadable" when loading**: you picked the wrong folder. Choose the folder that
  directly contains `manifest.json` (see Step 1, point 4).
- **No side panel appears**: if your browser doesn't support side panels for extensions, the summary opens in a
  small separate window instead.
- **A summary is slow or fails**: Google's free models are sometimes congested. While a summary runs, the panel
  shows each step with a timer, and **Progress details** lists everything that happened. A model that sends
  nothing for 20 seconds is skipped and the next one is tried; lighter "Flash-Lite" models usually still answer
  when the big ones are busy (the panel says when one was used). If all models fail, the error says why
  (overload, free-tier limit, or something else).
- **Settings → Test Gemini connection** sends a tiny test to your top 3 models and reports how quickly each one
  responds, plus the log of the last summary attempt. **Copy report** copies it for sharing; it shows only the last
  4 characters of your API key.
- **Free-tier limit reached**: the extension automatically tries the next free model; otherwise wait a bit.
  Daily limits reset at midnight Pacific time.

## Good to know

- **Privacy**: the text of the page you summarize is sent to Google's Gemini API. On the free tier Google may use
  it to improve its products, so don't summarize confidential pages.
- **Pages it can't read**: the browser's own pages (like `chrome://` pages), extension stores, and PDFs opened in
  the browser's PDF viewer.
- YouTube changes its internals from time to time. If transcripts stop working, that's the part to fix
  (`lib/extractors.js`).

## For developers

| File | What it does |
| --- | --- |
| `manifest.json` | Extension definition, permissions, shortcut |
| `background.js` | Opens the side panel when you click the icon |
| `sidepanel.html/.css/.js` | The panel UI and the summarize flow |
| `lib/extractors.js` | Code injected into the page to read article text, comments, YouTube transcripts |
| `lib/prompt.js` | The instructions given to Gemini (edit here to change the summary style) |
| `lib/gemini.js` | Gemini API calls and model selection |
| `lib/markdown.js` | Safe Markdown → HTML for the panel |
| `lib/tts.js` | Read aloud (Gemini speech models + browser voices) |
| `dev/live-test.mjs`, `dev/tts-test.mjs` | Terminal tools to test models live with your key (not part of the extension) |
| `dev/make-icons.ps1` | Redraws the clipboard icons in `icons/` (`powershell -File dev/make-icons.ps1 -OutDir icons`) |

**Live tests** (needs Node.js 18+): save your key in a file called `.gemini-key` in your home folder, then run
`node dev/live-test.mjs` (add `--long`, `--youtube <url> --show`, or `--models a,b`). It times each model and, with
`--show`, prints the summaries so you can compare them.

Extraction notes are logged in the panel's console: right-click the panel → **Inspect**.
