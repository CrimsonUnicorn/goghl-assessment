# Switchboard

Shared team inbox over a simulated messaging provider (Pigeon). See
`BRIEF.md` for the full spec, `TASK.md` for the build log (what's done, how,
and what's known-incomplete), `PROTOCOL.md` for the encrypted-notes threat
model, and `DECISIONS.md` for a summary of tradeoffs.

## Run from a clean clone

Requires Node 22+ and Docker.

```bash
npm install                 # root harness deps
npm run up                  # Mongo, Redis, Pigeon, IdP, Paybox in Docker
npm run scaffold:install    # server + web deps (same as switchboard.json's "install")
npm --prefix scaffold/server start   # same as switchboard.json's "start"
```

The server reads its config from `scaffold/server/src/config.ts`, whose
defaults already match the harness (`docker-compose.yml`, `harness/`) — no
`.env` file is required. `PORT` (and everything else) can still be
overridden via environment variables if needed.

To run the web UI in development (not required for the grading harness,
which talks to the HTTP/WS API directly):

```bash
npm run scaffold:web        # Vite dev server on :5173, proxies /api,/auth,/ws to :4000
```

Then open `http://localhost:5173` and log in via the mock IdP.

## Verifying

```bash
npm run doctor                         # sanity-check the stack is up
npm --prefix scaffold/server test      # 21 node --test tests (signature
                                        # verification, webhook idempotency,
                                        # claim race, reply idempotency)
npm --prefix scaffold/server run typecheck
npm --prefix scaffold/web run typecheck
npm run check                          # harness grading check
```

Stop any `tsx watch`/dev server bound to the check's ports before running
`npm run check` — a leftover process on the same port makes the check fail
with a misleading error.

## Layout

- `scaffold/server/src/` — Express + WS server. See `TASK.md` for a
  file-by-file account of what each piece does and why.
- `scaffold/web/src/` — React frontend (login, workspace switcher,
  conversation list/view, reply composer, encrypted notes).
- `harness/` — the grading/check scripts (given, not part of the submission).

## AI usage

Built with AI pair-programming assistance throughout (see `ai-logs/` for
exported session transcripts, as required by the brief).
