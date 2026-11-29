# Universal Survey Solver (Gemini)

A Tampermonkey userscript that fills out web surveys using Google's Gemini API. It puts a small floating bar on survey pages, comes with a setup dashboard, and has an optional Auto-Farm mode that answers questions and clicks Next for you.

THIS IS A WORK IN PROGRESS. EXPECT RAPID UPDATES AND CHANGES.

## Install

1. Install [Tampermonkey](https://www.tampermonkey.net/) (or Violentmonkey).
2. Install the script from [Greasy Fork](https://greasyfork.org/en/scripts/607189-universal-survey-solver-gemini).
3. On first install, the setup dashboard opens automatically so you can save your API key. Future updates from Greasy Fork happen automatically and keep your saved key and settings.

## Setup

### 1. Get a free Google AI Studio API key
1. Go to [aistudio.google.com/api-keys](https://aistudio.google.com/api-keys) and sign in with a Google account.
2. Click **Create API key** and copy it. No credit card is required.
3. Paste the key into the setup dashboard and click **Save Key**. You can reopen the dashboard anytime from the Tampermonkey menu (**âš™ï¸ Open Dashboard**).

*(Your key is stored locally in Tampermonkey so script updates won't wipe it.)*

### 2. Optional: Set up a Saved Profile
In the dashboard under **Saved Profile**, you can save a date of birth, ZIP code, city/state, job, income, and other basic details (or click **Fill Sample** to use a made-up persona). The script also remembers recent answers during a survey so it doesn't contradict itself and get screened out.

### 3. Start on a survey site
You can test it on the Practice Demo Survey linked in the dashboard, or jump straight into [gain.gg/surveys](https://gain.gg/surveys). Open a survey, wait for the page to load, and use the bottom-right bar or shortcuts below.

## Controls & Shortcuts

| Shortcut | Bar Button | What it does |
| :--- | :--- | :--- |
| `Alt + A` | **Solve** | Solves all unanswered questions on the page (or just what you highlighted). |
| `Alt + S` | **Next** | Clicks Next / Continue / Submit while ignoring Back, Cancel, and Exit. |
| `Alt + F` | **Auto** | Turns Auto-Farm on or off for the current tab. |
| `Alt + X` | **Stop** | Stops everything right away (cancels requests, typing, and Auto-Farm). |

Drag the bar anywhere on the screen using the left handle, or click `âˆ’` to shrink it down to a dot.

## What It Handles

- Radio buttons, checkboxes, and custom clickable card choices (including CloudResearch Sentry, Decipher ATM1D, QARTS rowpickers, Confirmit, CMIX, and SurveyJS)
- Matrix / Likert grids (sent in one API call per table) and multi-question pages (batches up to 8 choice/dropdown questions at once)
- Native `<select>` dropdowns, bootstrap-select, cascading location dropdowns (Country / State / County / City / ZIP), and custom ARIA / Select2 / Choices dropdowns
- Rank-sort widgets, card-rating carousels, and Confirmit carousels
- Numeric grids, constant-sum tables (e.g. rows that must add up to 100%), native and ARIA range sliders, dates, emails, and open-ended lists
- Text boxes with character/word limit detection, simulated typing, and an automatic retry if a validation error pops up
- Questions displayed as images
- "Other (please specify)" boxes, standalone consent checkboxes, attention checks, and "leave blank" trap checks
- Video pages (clicks play and waits until Next unlocks) and timed Next buttons (waits for countdowns)
- Fallback recovery for unusual page layouts, with local logs you can download or share from the dashboard
- Ignores list search/filter boxes, language switchers, chat inputs, video telemetry fields, and hidden honeypot / prompt-injection traps

## Auto-Farm & True Auto Mode

Auto-Farm (`Alt + F`) loops `Solve â†’ wait â†’ Next` and stays on across page reloads and redirects inside the active tab. If you switch to another browser tab, it pauses automatically so multiple tabs don't fight each other (switching to another app like Discord leaves it running).

Extra options in the dashboard:
- **True Auto Mode (off by default):** When a survey finishes or screens you out, it closes extra survey tabs and returns to `gain.gg/surveys` to pick the next survey automatically.
- **Pause on CAPTCHA (on by default):** Pauses on active CAPTCHAs, flashes the tab title, sends a browser notification, and resumes automatically once you solve it. If True Auto is on and you turn this off, it closes the CAPTCHA tab and goes back to `gain.gg/surveys`. Passive reCAPTCHA v3 corner badges are ignored either way.
- **Stuck pages & rate limits:** Stops if a page stays stuck after retries, and stops across tabs if every model hits a rate limit.
- **Pacing:** Uses randomized delays plus occasional 2â€“3 second pauses to avoid speeder flags.

## Models, Rate Limits & Speed

By default, the script uses **`gemma-4-26b-a4b-it`** and automatically fails over to **`gemma-4-31b-it`** and **`gemini-3.5-flash-lite`** if a model times out or hits a limit (with a 45-second cooldown before retrying a rate-limited model).

When you open [aistudio.google.com/rate-limit](https://aistudio.google.com/rate-limit?timeRange=last-1-day), the script also adds a simple summary box at the top showing how many daily prompts you have left and when they reset in your local time.

You can change typing and click speed near the top of the script:

```js
const SPEED_MODE = 'balanced'; // 'fast', 'balanced', or 'human'
```

## Hosting the Setup Dashboard (`index.html`)

This repo includes `index.html` for the setup dashboard:
1. Enable **GitHub Pages** in your repo settings (**Settings â†’ Pages â†’ Deploy from branch â†’ `main` / `(root)`**).
2. Set `WELCOME_PAGE_URL` near the top of the userscript to your GitHub Pages URL.

## Privacy

Your API key, saved profile, and fallback logs stay locally in Tampermonkey (`GM_setValue`).

The userscript itself only connects to:
- `generativelanguage.googleapis.com` (to answer survey questions)
- `update.greasyfork.org` (to check for script updates once per day)

If you click **Send Logs** on the dashboard, the dashboard page uploads the log (with internal prompts removed) to a public log host (`mclo.gs` or `bytebin.lucko.me`) so you can copy or email the share link.

## License

MIT â€” see [LICENSE](./LICENSE).
