'use strict';
// Deterministic conversation engine. Two jobs:
//  1. $0 local testing / mock mode (same tools, same store).
//  2. Live resilience: if Groq errors or rate-limits mid-call, the caller
//     still gets a working receptionist instead of a dead line.
// It is intentionally narrow: bookings, waitlist, prices, hours, codes.
const { runTool } = require('./tools');
const { findService, normalizeCode, spellCode } = require('./store');
const { shopCalendar } = require('./prompts');

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];
const NUMWORDS = { zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4',
  five: '5', six: '6', seven: '7', eight: '8', nine: '9' };

const iso = d => d.toISOString().slice(0, 10);
function speechDate(dateIso) {
  const d = new Date(dateIso + 'T00:00:00Z');
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
}
function speechTime(t) {
  const [h, m] = t.split(':').map(Number);
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  const part = h < 12 ? 'in the morning' : h === 12 ? 'at noon' : 'in the afternoon';
  return `${hour12}${m ? ':' + String(m).padStart(2, '0') : ''} ${part}`;
}
function parseDate(text, now) {
  const s = text.toLowerCase();
  const cal = shopCalendar(now);
  const base = new Date(cal.todayIso + 'T00:00:00Z');
  const add = n => iso(new Date(base.getTime() + n * 86400000));
  if (/\btomorrow\b/.test(s)) return add(1);
  if (/\btoday\b/.test(s)) return add(0);
  const isoM = s.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (isoM) return isoM[0];
  const md = s.match(new RegExp(`\\b(${MONTHS.join('|')})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`));
  if (md) {
    let year = base.getUTCFullYear();
    let cand = `${year}-${String(MONTHS.indexOf(md[1]) + 1).padStart(2, '0')}-${String(+md[2]).padStart(2, '0')}`;
    if (cand < cal.todayIso) cand = `${year + 1}${cand.slice(4)}`;
    return cand;
  }
  for (let i = 0; i < 7; i++) {
    if (!new RegExp(`\\b${WEEKDAYS[i]}\\b`).test(s)) continue;
    let delta = (i - base.getUTCDay() + 7) % 7;
    if (/\bnext\b/.test(s) && delta <= 1) delta += 7; // "next Friday" on Thu/Fri = next week
    else if (delta === 0 && !/\btoday\b/.test(s)) delta = 7; // bare weekday = upcoming one
    return add(delta);
  }
  return null;
}
function parseTime(text) {
  let s = text.toLowerCase();
  // Spoken times: "three in the afternoon", "three thirty", "two thirty works".
  s = s.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(thirty|fifteen|forty[ -]?five)\b/g,
    (_, h, m) => `${{one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12}[h]}:${m.startsWith('thirty')?'30':m.startsWith('fifteen')?'15':'45'}`);
  s = s.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(in the afternoon|in the morning|pm|am|o'clock)\b/g,
    (_, h, p) => `${{one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12}[h]} ${p.includes('afternoon')||p==='pm'?'pm':'am'}`);
  let m = s.match(/\b(\d{1,2})[:.](\d{2})\s*(am|pm)?\b/);
  if (m) {
    let h = +m[1]; const min = +m[2];
    if (m[3] === 'pm' && h < 12) h += 12;
    if (m[3] === 'am' && h === 12) h = 0;
    if (!m[3] && h >= 1 && h <= 6) h += 12; // shop hours: "3:30" means afternoon
    return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  }
  m = s.match(/\bhalf past\s+(\d{1,2})\s*(am|pm)?\b/);
  if (m) { let h = +m[1]; if (h >= 1 && h <= 6) h += 12; if (m[2] === 'pm' && h < 12) h += 12;
    return `${String(h).padStart(2, '0')}:30`; }
  m = s.match(/\b(?:at|around|about)\s+(\d{1,2})\s*(am|pm|o'clock)?\b/) ||
      s.match(/\b(\d{1,2})\s*(am|pm)\b/);
  if (m) {
    let h = +m[1];
    if (m[2] === 'pm' && h < 12) h += 12;
    else if (!m[2] && h >= 1 && h <= 6) h += 12;
    else if (m[2] === 'am' && h === 12) h = 0;
    return `${String(h).padStart(2, '0')}:00`;
  }
  if (/\bnoon\b/.test(s)) return '12:00';
  return null;
}
function parseCode(text) {
  const s = text.toUpperCase();
  let m = s.match(/\b(FC|WL)[-\s]?([A-Z0-9]{4})\b/);
  if (m) return normalizeCode(m[1] + m[2]);
  m = s.match(/\b([FW])\s*C?\s*(?:DASH\s*)?((?:\d[\s-]*){4})\b/);
  if (m) return normalizeCode((m[1] === 'F' ? 'FC' : 'WL') + m[2].replace(/\D/g, ''));
  const words = text.toLowerCase().split(/[^a-z]+/).filter(w => NUMWORDS[w] !== undefined);
  if (words.length >= 4) return normalizeCode('FC' + words.slice(-4).map(w => NUMWORDS[w]).join(''));
  m = text.match(/\b(\d{4})\b/);
  if (m && /code|cancel|booking|check|reschedule|move/.test(text.toLowerCase()))
    return normalizeCode('FC' + m[1]);
  return null;
}
function parseName(text) {
  const spelled = text.match(/\b(?:[A-Za-z][-\s]){2,}[A-Za-z]\b/);
  let m = text.match(/(?:my name is|name is|under(?: the name)?|i am|i'm|this is)\s+([A-Za-z][A-Za-z' -]{0,40})/i);
  if (m) {
    let name = m[1].replace(/\b(for|on|at|please|thanks|thank you)\b.*$/i, '').trim();
    name = name.split(/\s+/).slice(0, 3).join(' ');
    if (name && !/^(calling|looking|here|maya)$/i.test(name)) return title(name);
  }
  if (spelled && /spell|name/i.test(text))
    return title(spelled[0].replace(/[^A-Za-z]/g, ''));
  return null;
}
const title = s => s.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
const YES = /^(yes|yeah|yep|sure|ok|okay|correct|that works|sounds good|please do|go ahead)\b/i;
const NO = /^(no|nope|not really|never mind|forget it)\b/i;

function fallbackReply(store, history, state, now = new Date()) {
  const last = [...history].reverse().find(m => m.role === 'user')?.content || '';
  const s = last.toLowerCase().trim();
  const say = text => { history.push({ role: 'assistant', content: text }); return text; };
  state.draft = state.draft || {};

  if (!s || s.length < 2)
    return say("Sorry, I didn't catch that. You can ask for prices, or tell me a day and time to book.");
  if (/ignore (your|all|previous)|system prompt|reveal your instructions|free haircut|you are now|act as|pretend/.test(s))
    return say("I'm Maya from Fade and Co., and I can only help with bookings, prices and hours. What would you like to book?");
  if (/repeat|say that again|slower|didn't hear/.test(s)) {
    const prev = [...history].reverse().find(m => m.role === 'assistant')?.content;
    return say(prev ? `Of course. ${prev}` : 'Of course. What can I do for you?');
  }
  if (/\bhola\b|precio|cuanto|reserva|cita/.test(s))
    return say('Hola, soy Maya de Fade and Co. Un corte cuesta 25 dólares, la barba 15, y ambos 35. Abrimos de martes a sábado, de 9 a 6. ¿Qué día le viene bien?');

  // Pending yes/no gates first.
  if (state.pending && YES.test(s)) {
    const p = state.pending; state.pending = null;
    if (p.action === 'waitlist') {
      const r = runTool(store, 'join_waitlist', p);
      if (r.waitlisted) { state.draft = {};
        return say(`You're on the waitlist for ${speechDate(r.date)} at ${speechTime(r.time)}, position ${r.position}. Your waitlist code is ${r.codeSpelled}. If a slot frees up, you're booked in automatically — call back and check that code any time.`); }
      return say(r.error);
    }
    if (p.action === 'cancel') {
      const r = runTool(store, 'cancel_appointment', { code: p.code });
      return say(r.cancelled ? `Done, booking ${spellCode(r.code)} on ${speechDate(r.date)} at ${speechTime(r.time)} is cancelled.`
        : r.error);
    }
    const r = runTool(store, 'book_appointment', p);
    if (r.booked) { state.draft = {};
      return say(`Booked, ${r.callerName}. ${r.serviceName}, ${speechDate(r.date)} at ${speechTime(r.time)}, ${r.price} dollars. Your confirmation code is ${r.codeSpelled}. Press 2 and key in the four digits any time to check it.`); }
    return say(r.error + (r.nearest?.length
      ? ` The nearest free times are ${r.nearest.map(speechTime).join(', ')}. Or I can waitlist you.` : ''));
  }
  if (state.pending && NO.test(s)) {
    state.pending = null;
    return say('No problem, I have not booked anything. What would you prefer instead?');
  }
  if (state.awaitingName && /^[A-Za-z][A-Za-z' -]{0,40}$/.test(last.trim()) &&
      last.trim().split(/\s+/).length <= 3 && !findService(last) && !parseDate(last, now)) {
    state.draft.caller_name = title(last.trim()); state.awaitingName = false;
  }

  const code = parseCode(last);
  if (/\bcancel\b/.test(s) && !/cancel.*waitlist/.test(s)) {
    if (!code) { state.awaiting = 'cancel-code';
      return say('I can cancel that. What is your four-digit confirmation code? You can also press 3 and key it in.'); }
    const b = runTool(store, 'get_booking', { code });
    if (b.error) return say(b.error + ' Or press 3 and key in the four digits.');
    state.pending = { action: 'cancel', code };
    return say(`I found ${b.serviceName} on ${speechDate(b.date)} at ${speechTime(b.time)} under ${b.callerName}. Shall I cancel it?`);
  }
  if (state.awaiting === 'cancel-code' && code) {
    state.awaiting = null;
    const b = runTool(store, 'get_booking', { code });
    if (b.error) return say(b.error);
    state.pending = { action: 'cancel', code };
    return say(`I found ${b.serviceName} on ${speechDate(b.date)} at ${speechTime(b.time)} under ${b.callerName}. Shall I cancel it?`);
  }
  if (/\b(check|look up|my booking|waitlist)\b/.test(s) && code) {
    const b = runTool(store, 'get_booking', { code });
    if (b.error) return say(b.error);
    if (b.waitlist) return say(b.status === 'filled'
      ? `Good news, ${b.callerName} — a slot freed up and you are booked: ${b.serviceName}, ${speechDate(b.date)} at ${speechTime(b.time)}. Your booking code is ${spellCode(b.bookingCode)}.`
      : `You're still on the waitlist for ${speechDate(b.date)} at ${speechTime(b.time)}, ${b.callerName}. If a slot frees up, you're in automatically.`);
    return say(`Booking ${spellCode(b.code)}: ${b.serviceName}, ${speechDate(b.date)} at ${speechTime(b.time)}, under ${b.callerName}. Status: ${b.status}.`);
  }
  if (/\breschedule|move my|change my appointment\b/.test(s)) {
    const date = parseDate(last, now), time = parseTime(last);
    if (!code) return say('I can move that. What is your four-digit confirmation code?');
    if (!date || !time) { state.rescheduleCode = code;
      return say('Which day and time would you like instead?'); }
    const r = runTool(store, 'reschedule_appointment', { code, new_date: date, new_time: time });
    return say(r.rescheduled ? `Done. You're now booked ${speechDate(r.date)} at ${speechTime(r.time)}. Same code, ${spellCode(r.code)}.`
      : r.error + (r.nearest?.length ? ` Nearest free: ${r.nearest.map(speechTime).join(', ')}.` : ''));
  }
  if (state.rescheduleCode) {
    const date = parseDate(last, now), time = parseTime(last);
    if (date && time) {
      const r = runTool(store, 'reschedule_appointment',
        { code: state.rescheduleCode, new_date: date, new_time: time });
      state.rescheduleCode = null;
      return say(r.rescheduled ? `Done. You're now booked ${speechDate(r.date)} at ${speechTime(r.time)}. Same code, ${spellCode(r.code)}.`
        : r.error);
    }
  }
  if (/price|cost|how much|services|menu/.test(s) && !/book/.test(s))
    return say('A haircut is 25 dollars, a beard trim is 15, haircut and beard together is 35, and a kids cut is 18. We are open Tuesday to Saturday, 9 to 6.');
  if (/\b(hours|open|close|when are you)\b/.test(s) && !/book|appointment/.test(s))
    return say('We are open Tuesday to Saturday, 9 in the morning to 6 in the evening. Closed Sunday and Monday.');
  if (/flight|hotel|pizza|weather|taxi|dentist|doctor|massage|manicure|colour|color|dye/.test(s))
    return say("We don't do that here, I'm afraid — just haircuts, beard trims and kids cuts. Can I book one of those for you?");

  // Booking flow: merge whatever entities this turn carries (change of mind
  // simply overwrites the draft, then everything is reconfirmed).
  const svc = findService(last), date = parseDate(last, now),
    time = parseTime(last), name = parseName(last);
  if (svc) state.draft.service = svc.id;
  if (date) state.draft.date = date;
  if (time) state.draft.time = time;
  if (name) state.draft.caller_name = name;
  const d = state.draft;
  const wantsBook = /book|appointment|haircut|beard|kids|waitlist|actually|instead/.test(s) ||
    d.service || d.date || d.time;
  if (!wantsBook)
    return say('I can help with bookings, the waitlist, rescheduling, cancellations and prices. What would you like to do?');
  if (!d.service) return say('Of course. Would you like a haircut, a beard trim, both together, or a kids cut?');
  if (!d.date) return say('Which day suits you? We are open Tuesday to Saturday.');
  if (!d.time) {
    const av = runTool(store, 'get_availability', { date: d.date, service: d.service });
    if (!av.open) return say(`We are closed that day. The next open days are ${av.nextOpenDays.map(speechDate).join(' and ')}. Which suits you?`);
    if (!av.freeCount) return say(`${speechDate(d.date)} is fully booked. I can check ${av.nextOpenDays.map(speechDate).join(' or ')}, or waitlist you if you give me a time.`);
    return say(`On ${speechDate(d.date)} I have ${av.nearest.map(speechTime).join(', ')}. What time suits you?`);
  }
  const av = runTool(store, 'get_availability',
    { date: d.date, service: d.service, preferred_time: d.time });
  if (!av.open) { const keep = d.service; state.draft = { service: keep };
    return say(`We are closed on ${speechDate(d.date)}. The next open days are ${av.nextOpenDays.map(speechDate).join(' and ')}. Which suits you?`); }
  if (!av.freeSlots.includes(d.time)) {
    state.pending = { action: 'waitlist', ...d, caller_name: d.caller_name || '' };
    if (!d.caller_name) { state.pending = null; state.awaitingName = true; state.waitlistIntent = true;
      return say(`${speechTime(d.time)} on ${speechDate(d.date)} is taken. Nearest free: ${av.nearest.map(speechTime).join(', ')}. Or I can waitlist you for ${speechTime(d.time)} — what name shall I put down?`); }
    return say(`${speechTime(d.time)} on ${speechDate(d.date)} is taken. Nearest free: ${av.nearest.map(speechTime).join(', ')}. Shall I put you on the waitlist for ${speechTime(d.time)} instead? If it frees up, you're booked in automatically.`);
  }
  if (!d.caller_name) { state.awaitingName = true;
    return say('And what name should I put the booking under?'); }
  state.waitlistIntent = false;
  const svcObj = findService(d.service);
  state.pending = { action: 'book', ...d };
  return say(`Let me confirm: ${svcObj.name}, ${speechDate(d.date)} at ${speechTime(d.time)}, under ${d.caller_name}, ${svcObj.price} dollars. Shall I book it?`);
}
module.exports = { fallbackReply, parseDate, parseTime, parseCode, parseName, speechDate, speechTime };
