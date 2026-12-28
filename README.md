# Family Meals app

Static web app (installable on a phone). Contains no family data: it reads and writes a private data repo using a token entered once per device.

Files: `index.html` (the app), `fm-db.js` (GitHub-backed storage), `sw.js` + `manifest.webmanifest` (offline and install).

## Tests (added Dec 22)
- **Unit tests** (`npm test`, Node 22.6+): `tests/core.test.mjs` covers `core.js` (dates, which week a meal belongs to, pantry matching); `tests/skylight-plan.test.mjs` covers the Skylight sync rules in `supabase/functions/skylight/plan.ts` (moves, renames, removals, frame-side changes reported not overwritten, make-ahead reminder times, grocery follow-ups). No network.
- **Browser tests** (`npm run test:e2e`): `tests/e2e/` opens the real app in headless Chromium with made-up household data (`fixtures.mjs`) and fake GitHub, Skylight and recipe-import services (`harness.mjs`). Covers the Week tab, the Cook tab list and Tonight shortcut, jump buttons, What can we make?, link and photo import (including errors and one-recipe-per-picture), and when Skylight sync runs. Set `CHROME_PATH` to use an installed Chrome.
- **GitHub Actions** (`.github/workflows/tests.yml`) runs both on every push.
- Logic worth testing goes in `core.js` (browser and Node) or `plan.ts` (the Skylight function), not inline in `index.html`. Never put the household's real data in this public repo; add to the fixtures instead.

## Harris Teeter cart (added Dec 22)
Groceries tab → "Harris Teeter cart" card, backed by the Supabase `kroger` function (source in supabase/functions/kroger) and Kroger's public API (Kroger developer app "walkernullmeals2026"; keys in the function secrets KROGER_CLIENT_ID / KROGER_CLIENT_SECRET).
- Connect once: the function sends the household to Kroger's sign-in and Kroger redirects back to the function (`https://llxfgkxooclkqaazjqbg.supabase.co/functions/v1/kroger`, the app's registered redirect URI), which keeps the refresh token in `private.kroger_auth` and returns to the app with `?kroger=connected`.
- Pick the store once (ZIP search, Harris Teeter stores first). Fill my cart: this week's unchecked grocery lines are matched to products at that store (first time by search; afterwards from `settings/kroger.map`, keyed by the line's item name), shown for review with price and quantity (the leading package count of `buy`), then added with Pickup or Delivery. The API can only add to the cart; checkout always happens on harristeeter.com.
- The card is hidden when the function has no Kroger keys. Test: tests/e2e/kroger.test.mjs.

## Receipts (on demand, added Dec 23)
Groceries tab → Receipt card. It takes photos and screenshots (redrawn as JPEGs), PDFs (stored as-is in photos/, up to 10 MB each, sent to Claude as documents), and text-type files such as a saved receipt email, .txt, .html or .csv (read in the browser into the text box). Sending a receipt saves the files and a `receipt` request to the data repo, then calls the Supabase `receipt` function (source in supabase/functions/receipt; uses the ANTHROPIC_API_KEY secret). The function reads the receipt with Claude, matches it to this week's list, and saves the list, pantry and recipe changes back in about a minute; `apply.ts` holds the bookkeeping rules (tests/receipt-apply.test.mjs). When the app opens it retries any receipt left waiting and reads forwarded receipt emails (`inbox` action). The hourly cloud check only steps in when a receipt has waited more than 30 minutes. Test: tests/e2e/receipt.test.mjs.

## Claude in the app (added Dec 28)
The GitHub Pages app has no built-in Claude, so fm-db.js supplies the same `sample(input, opts)`, `sample.json` and `sample.limits` calls the app gets as a Claude artifact, answered by the Supabase `ask` function (source in supabase/functions/ask; uses the ANTHROPIC_API_KEY secret). That makes Ask, Craving something?, Balance the week, recipe checks, the household-rules check, and the Kitchen, Household and Pantry editors answer right away. `modelTier: "quick"` runs on Haiku, everything else on Sonnet. Spending guard: 400 calls a day for the household and 20 a minute per phone, counted in `private.ask_usage`. When an Ask question asks for a change to the saved data, the answer is saved with `change: "pending"` and the hourly cloud check makes the change. Tests: tests/ask-lib.test.mjs, tests/e2e/ask.test.mjs.
