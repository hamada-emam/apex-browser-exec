# AGENTS.md — apex-browser-exec

Public mirror of the browser executor (`exec/browser-exec.mjs` + `.github/workflows/exec.yml`).
It is kept public on purpose: public repos get free GitHub Actions minutes. Nothing secret belongs here.

## Contract
Same dispatch shape as `apex-browser`: workflow `exec.yml`, input `job` = base64 JSON, results committed
under `runs/<id>/`. Proof runs live in `runs/` (for example `runs/pub-proof-2`).

## Test
No unit tests. Dispatch one job and read `runs/<id>/result.json`; a run without a result file did not happen.

## Rules
- This repo is public. Never commit a token, key, cookie, phone number, or any value from the bot's env.
  The bot's secret gate blocks key-shaped content before a push, but do not rely on it: do not paste secrets here.
- Keep `exec/browser-exec.mjs` and the workflow in sync with `apex-browser`; this is a mirror, not a fork.
