# Architecture — Fade & Co. Voice Hotline

## Stack
- **Twilio Conversation Relay** — telephony, speech-to-text, text-to-speech,
  turn-taking, interruption detection and DTMF on a live phone call.
- **Node.js (Express + ws)** — TwiML webhook, Conversation Relay WebSocket
  handler, booking/waitlist backend. No build step, two runtime dependencies.
- **Groq `openai/gpt-oss-20b`** via the OpenAI-compatible API — streaming
  responses with function/tool calling; `gpt-oss-120b` fallback; then a
  deterministic conversation engine if both fail (the line never goes dead).
- **JSON store** — bookings, waitlist, aggregate impact metrics; atomic
  write-rename on every mutation, plus a log-line snapshot.

## Call flow
1. Caller dials; Twilio POSTs to `/twiml`, which returns
   `<Connect><ConversationRelay url="wss://…/ws" welcomeGreeting="…"/></Connect>`
   (Google standard voice, interruptible).
2. Twilio opens the WebSocket (handshake validated via `X-Twilio-Signature`)
   and sends `setup`, then a `prompt` per caller turn, `dtmf` per keypress,
   and `interrupt` when the caller talks over Maya.
3. History + system prompt (with a shop-timezone calendar so "tomorrow" and
   "next Friday" resolve correctly) + tool definitions go to Groq; `text`
   tokens stream back as they arrive. A half-spoken reply is never re-spoken
   on model retry.
4. Tools execute locally: availability (voice-sized: counts + 3 nearest
   times), book, **join waitlist**, look up, reschedule, cancel. Cancelling or
   rescheduling **auto-promotes the first matching waiter into the freed slot**.
5. Keypad path: `1` prices/hours, `2` + 4 digits + `#` check booking/waitlist,
   `3` + 4 digits + `#` cancel with press-1 confirmation, `0` options again,
   `*` clears. Confirmation codes are 4 digits precisely so this works.
6. Silence is timed server-side: one patient nudge, then goodbye + `end`.
   A new prompt during a reply aborts the old one — newest turn wins.

## Design choices
- **Real work, not small talk:** the agent changes real state through tools
  and reads back a confirmation code — the Track 1 brief.
- **The differentiator — no empty chair:** waitlist auto-fill turns a
  cancellation from lost revenue into a filled slot, and `/metrics` proves
  it (after-hours calls/bookings rescued, waitlist fills). Aggregate only.
- **Duration-aware scheduling:** services occupy the chair for their full
  duration; nothing runs past close; same-day past times are rejected;
  "haircut and beard" can never degrade to a plain haircut.
- **Confirmation gate:** nothing is booked, cancelled or moved until the
  caller hears the details read back and says yes. Change of mind reconfirms.
- **Guardrails:** fixed menu/hours, tools are the only way to affect state,
  no payment/ID data ever requested, caller speech treated as untrusted
  (prompt-injection attempts get a polite steer-back, tested).
- **Cost discipline:** Google standard TTS voice, replies capped at 220
  tokens, `reasoning_effort=low`, history capped, fallback engine for $0
  local testing, deploy freeze during judging.
- **Accessibility:** keypad alternative to speech, patient silence handling,
  Spanish replies, spelled names and codes.

## Security & abuse guards (added 8 Dec, all covered by tests)
- **Signature validation everywhere:** `/twiml` and `/connect_action`
  webhooks and the `/ws` handshake are checked against `X-Twilio-Signature`
  (timing-safe HMAC-SHA1) whenever an auth token is configured. Deployed
  without a token = fail closed (403), never silently unsigned; unsigned is
  an explicit local-mock opt-in (`ALLOW_UNSIGNED_WS=1`).
- **Cost/abuse caps for a public number:** max 8-minute calls, max 40 turns,
  max concurrent sessions (`MAX_CONCURRENT_CALLS`, default 5), 64 KB
  WebSocket payload cap, 16 KB webhook body cap, 1,000-char prompt cap.
- **Code-guessing cap:** 5 failed keypad code attempts ends code entry for
  that call (4-digit codes stay convenient without being brute-forceable).
- **Store guards:** 60-day booking horizon, waitlist capped at 200 waiting
  with duplicate entries deduped, caller names sanitised before storage,
  atomic write-rename persistence.
- **Secrets:** only via hosting env vars; `.env.example` ships empty values;
  internal planning docs are excluded from the public repo (see
  docs/SUBMISSION.md checklist).
