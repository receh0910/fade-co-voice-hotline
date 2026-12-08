# Fade & Co. — The Chair That Never Sits Empty

An AI phone receptionist for a barbershop, built for the
[Twilio Voice AI Hackathon](https://twilio.devpost.com/) (Track 1: The Voice AI Agent).

**The problem:** a one-chair barbershop loses money twice — calls that ring out
after hours, and chairs that sit empty when someone cancels. Fade & Co. fixes
both. Maya answers every call, books real appointments by voice, and when a
slot frees up, the first person on the waitlist is **booked in automatically**.
No missed calls. No empty chair.

The business is fictional; the backend is real. Every booking, cancellation
and waitlist promotion is a real record created through tool calling mid-call.

## What a caller can do

- Ask prices and hours — by voice, or **press 1** on the keypad
- Book, reschedule or cancel — with a spoken confirmation before anything changes
- Join the **waitlist** for a taken slot; get auto-booked when it frees up,
  then check the waitlist code to hear the good news
- **Press 2 + four digits** to check a booking without speaking (noisy street,
  speech difficulties, privacy) — or **press 3** to cancel by keypad
- Speak Spanish and be answered in Spanish
- Interrupt Maya mid-sentence; change their mind mid-booking; spell a hard name

## How it works

```
Caller → Twilio number → Conversation Relay (STT/TTS/turn-taking/DTMF)
       → WebSocket → this server (Node.js)
       → Groq LLM (streaming, tool calls) ──fails?──▶ deterministic fallback engine
       → booking tools → JSON store (bookings + waitlist + impact metrics)
```

- **Duration-aware chair:** a 45-minute haircut+beard blocks the next start
  time and can never run past closing. No double-bookings, ever.
- **Voice-sized answers:** availability returns the 3 nearest times, never a
  list of 18 slots read aloud. Confirmation codes are 4 digits — easy to
  spell, easy to key in.
- **Never a dead line:** if the LLM errors or rate-limits mid-call, a
  deterministic conversation engine takes over through the same tools.
  Interruptions abort the stream; silence gets one patient nudge, then goodbye.
- **Impact you can see:** `GET /metrics` reports calls answered, after-hours
  calls and bookings rescued, cancellations, and waitlist auto-fills —
  aggregate counts only, no personal data.
- Webhook and WebSocket handshakes are validated with the Twilio signature
  (fail-closed when deployed); caller speech is untrusted input and cannot
  change Maya's role or prices. Abuse guards: max call duration/turns,
  concurrent-call cap, keypad code-guessing cap, 60-day booking horizon.

## Run locally ($0, no Twilio account needed)

```bash
npm install
npm test          # 31 tests: booking, waitlist, adversarial conversation,
                  # DTMF keypad, interrupt/silence, mock Relay session,
                  # signature/abuse guards
npm run sim       # text conversation simulator (fallback engine, no key)
npm start         # server on :3000 — /health, /metrics, /twiml, ws /ws
```

Without `GROQ_API_KEY` the deterministic fallback engine answers through the
same tool path, so the full flow — including waitlist auto-fill — can be
tested for free. Copy `.env.example` to `.env` for live use; never commit secrets.

## Live setup

1. Deploy anywhere with public HTTPS/WSS (set `PUBLIC_BASE_URL`, `SHOP_TIMEZONE`).
2. Twilio Console: accept the Predictive and Generative AI/ML Features Addendum
   (Voice → Settings → Privacy & Security) to enable Conversation Relay.
3. Point the phone number's voice webhook at `https://<host>/twiml`.

See `docs/ARCHITECTURE.md`, `docs/DEMO-SCRIPT.md` and `PLAN.md`.

## License

MIT — see [LICENSE](LICENSE).
