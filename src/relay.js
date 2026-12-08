'use strict';
const { NUDGE, GOODBYE, GREETING, shopCalendar } = require('./prompts');
const { speechDate, speechTime } = require('./fallback');
const { spellCode, OPEN_DAYS, OPEN_HOUR, CLOSE_HOUR } = require('./store');

// One Conversation Relay session per WebSocket.
// Inbound: setup / prompt / dtmf / interrupt / info / error
// Outbound: text tokens (streamed) / end
// Keypad (DTMF) accessibility path, announced in the greeting:
//   1 = prices & hours · 2 + 4 digits + # = check booking ·
//   3 + 4 digits + # = cancel (then 1 confirm / 2 keep) · 0 = hear options again
function handleRelay(ws, { llm, store, silenceMs = 20000,
  maxTurns = 40, maxCallMs = 8 * 60 * 1000, maxCodeAttempts = 5 } = {}) {
  // Abuse/cost guards for a public number: one call can never run (and
  // bill Relay minutes) without bound, and 4-digit codes cannot be
  // brute-forced by keypad within a call.
  const history = [];
  let abort = null, silenceTimer = null, nudged = false, callSid = null, turns = 0;
  let busy = false, generation = 0;
  let dtmfMode = null, dtmfBuffer = '', dtmfCancelCode = null, failedCodes = 0;
  const callTimer = setTimeout(() => {
    speak('Thanks for calling Fade and Co. I need to wrap up this call now — please call back if you need anything else. Goodbye!');
    send({ type: 'end', handoffData: JSON.stringify({ reason: 'max_duration' }) });
    ws.close();
  }, maxCallMs);
  if (callTimer.unref) callTimer.unref();
  const send = obj => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
  const speak = text => send({ type: 'text', token: text, last: true, interruptible: true });

  function armSilence() {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => {
      if (!nudged) { nudged = true; speak(NUDGE); armSilence(); }
      else { speak(GOODBYE); send({ type: 'end', handoffData: JSON.stringify({ reason: 'silence' }) }); ws.close(); }
    }, silenceMs);
  }
  function describeBooking(b) {
    if (b.error) return b.error + ' Press 2 and key in the four digits to try again.';
    if (b.waitlist) return b.status === 'filled'
      ? `Good news, ${b.callerName}. A slot freed up and you are booked: ${b.serviceName}, ${speechDate(b.date)} at ${speechTime(b.time)}. Your booking code is ${spellCode(b.bookingCode)}.`
      : `You are still on the waitlist for ${speechDate(b.date)} at ${speechTime(b.time)}, ${b.callerName}. If a slot frees up, you are in automatically.`;
    return `Booking ${spellCode(b.code)}: ${b.serviceName}, ${speechDate(b.date)} at ${speechTime(b.time)}, under ${b.callerName}. Status: ${b.status}.`;
  }
  function onDtmf(digit) {
    nudged = false; clearTimeout(silenceTimer);
    if (dtmfCancelCode) {
      const code = dtmfCancelCode; dtmfCancelCode = null;
      if (digit === '1') {
        const r = store.cancel(code);
        speak(r.cancelled ? `Done. Booking ${spellCode(r.code)} is cancelled.`
          : 'That booking could not be cancelled. ' + r.error);
      } else speak('Kept. Your booking is unchanged.');
      return armSilence();
    }
    if (dtmfMode) {
      if (digit === '*') { dtmfBuffer = ''; speak('Cleared. Key in the four digits, then press hash.'); }
      else if (digit === '#') {
        const mode = dtmfMode, digits = dtmfBuffer;
        dtmfMode = null; dtmfBuffer = '';
        if (!/^\d{4}$/.test(digits)) speak('That was not four digits. Press 2 to check a booking, or press 3 to cancel.');
        else if (mode === 'lookup') {
          store.metrics.dtmfLookups++;
          const fc = store.get('FC-' + digits);
          const found = fc.error ? store.get('WL-' + digits) : fc;
          if (found.error) failedCodes++;
          speak(describeBooking(found));
        } else {
          const b = store.get('FC-' + digits);
          if (b.error || b.waitlist) { failedCodes++;
            speak('No booking found with that code. Press 3 and key in the four digits to try again.'); }
          else { dtmfCancelCode = b.code;
            speak(`Found ${b.serviceName} on ${speechDate(b.date)} at ${speechTime(b.time)} under ${b.callerName}. Press 1 to cancel it, or 2 to keep it.`); }
        }
      } else if (/^\d$/.test(digit)) {
        dtmfBuffer += digit;
        if (dtmfBuffer.length === 4) { /* wait for # so caller can correct with * */ }
      }
      return armSilence();
    }
    switch (digit) {
      case '1': speak('A haircut is 25 dollars, a beard trim is 15, haircut and beard together is 35, and a kids cut is 18. We are open Tuesday to Saturday, 9 to 6. To book, just tell me a day and time.'); break;
      case '2':
        if (failedCodes >= maxCodeAttempts) { speak('Too many incorrect codes on this call. Please call back, or just speak to me.'); break; }
        dtmfMode = 'lookup'; dtmfBuffer = '';
        speak('Key in the four digits of your confirmation code, then press hash. Star clears.'); break;
      case '3':
        if (failedCodes >= maxCodeAttempts) { speak('Too many incorrect codes on this call. Please call back, or just speak to me.'); break; }
        dtmfMode = 'cancel'; dtmfBuffer = '';
        speak('To cancel, key in the four digits of your confirmation code, then press hash. Star clears.'); break;
      case '0': speak(GREETING); break;
      default: speak('Press 1 for prices, 2 to check a booking, 3 to cancel, or just speak to me.'); break;
    }
    armSilence();
  }

  ws.on('message', async raw => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    switch (msg.type) {
      case 'setup': {
        callSid = msg.callSid;
        const cal = shopCalendar();
        const hour = Number(new Intl.DateTimeFormat('en-GB',
          { timeZone: cal.timeZone, hour: '2-digit', hour12: false }).format(new Date()));
        const day = new Date(cal.todayIso + 'T00:00:00Z').getUTCDay();
        const afterHours = hour < OPEN_HOUR || hour >= CLOSE_HOUR || !OPEN_DAYS.includes(day);
        if (store) store.recordCall({ afterHours });
        console.log(JSON.stringify({ event: 'call_setup', callSid, from: msg.from, to: msg.to, afterHours }));
        armSilence();
        break;
      }
      case 'prompt': {
        if (msg.last === false) break;
        const text = (msg.voicePrompt || '').trim().slice(0, 1000);
        if (!text) break;
        nudged = false; clearTimeout(silenceTimer); turns++;
        if (turns > maxTurns) {
          speak('Thanks for calling Fade and Co. I need to wrap up this call now — please call back if you need anything else. Goodbye!');
          send({ type: 'end', handoffData: JSON.stringify({ reason: 'max_turns' }) });
          ws.close(); break;
        }
        if (busy && abort) abort.abort(); // caller spoke over us: newest turn wins
        const gen = ++generation;
        history.push({ role: 'user', content: text });
        abort = new AbortController(); busy = true;
        try {
          await llm.reply(history,
            token => { if (gen === generation) send({ type: 'text', token, last: false, interruptible: true }); },
            abort.signal);
          if (gen === generation) send({ type: 'text', token: '', last: true, interruptible: true });
        } catch (e) {
          if (e.name === 'AbortError') {
            if (gen === generation) send({ type: 'text', token: '', last: true, interruptible: true });
          } else console.error('reply error', e.message);
        } finally { if (gen === generation) { busy = false; armSilence(); } }
        break;
      }
      case 'interrupt':
        if (abort) abort.abort();
        console.log(JSON.stringify({ event: 'interrupt', callSid, heard: msg.utteranceUntilInterrupt || '' }));
        break;
      case 'dtmf':
        console.log(JSON.stringify({ event: 'dtmf', callSid, digit: msg.digit }));
        if (store) onDtmf(String(msg.digit || ''));
        break;
      case 'error':
        console.error(JSON.stringify({ event: 'relay_error', callSid, description: msg.description }));
        break;
      default: break;
    }
  });
  ws.on('close', () => {
    clearTimeout(silenceTimer); clearTimeout(callTimer); if (abort) abort.abort();
    console.log(JSON.stringify({ event: 'call_end', callSid, turns }));
  });
}
module.exports = { handleRelay };
