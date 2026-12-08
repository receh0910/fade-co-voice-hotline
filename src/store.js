'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SERVICES = [
  { id: 'haircut', name: 'Haircut', price: 25, durationMin: 30 },
  { id: 'beard-trim', name: 'Beard trim', price: 15, durationMin: 20 },
  { id: 'haircut-beard', name: 'Haircut + beard', price: 35, durationMin: 45 },
  { id: 'kids-cut', name: 'Kids cut (under 12)', price: 18, durationMin: 25 },
];
// Tue-Sat 09:00-18:00, closed Sun/Mon. Starts every 30 min, one chair.
// A booking occupies the chair for its FULL duration: a 45-min combo at
// 10:00 blocks a 10:30 start, and nothing may run past 18:00.
const OPEN_DAYS = [2, 3, 4, 5, 6];
const OPEN_HOUR = 9, CLOSE_HOUR = 18;

function slotsForDay() {
  const out = [];
  for (let h = OPEN_HOUR; h < CLOSE_HOUR; h++)
    for (const m of [0, 30]) out.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
  return out;
}
const toMin = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
const overlaps = (aS, aD, bS, bD) => aS < bS + bD && bS < aS + aD;
function parseDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return null;
  const d = new Date(date + 'T00:00:00Z');
  return Number.isNaN(d) || d.toISOString().slice(0, 10) !== date ? null : d;
}
// Most-specific first: "haircut and beard" must NOT degrade to "haircut".
function findService(q) {
  if (!q) return null;
  const s = String(q).toLowerCase().replace(/[^a-z0-9+ ]/g, ' ').replace(/\s+/g, ' ').trim();
  const byId = SERVICES.find(v => v.id === s.replace(/ /g, '-'));
  if (byId) return byId;
  if (/\bkids?\b|\bchild/.test(s)) return SERVICES[3];
  const hair = /\bhair\s?cut\b|\bhair\b/.test(s), beard = /\bbeard\b|\bshave\b/.test(s);
  if (hair && beard) return SERVICES[2];
  if (beard) return SERVICES[1];
  if (hair) return SERVICES[0];
  return null;
}
// Accept codes as spoken/typed: "fc 4 8 2 1", "F-C-4821", lowercase, old hex.
function normalizeCode(code) {
  const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const m = c.match(/^(FC|WL)([A-Z0-9]{4})$/);
  return m ? `${m[1]}-${m[2]}` : c;
}
// Names are spoken back and stored: strip control/markup characters and
// collapse whitespace so a stored name can never carry an injection payload.
const cleanName = n => String(n || '').replace(/[\u0000-\u001f\u007f<>`]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, 60);
const spellCode = code => normalizeCode(code).split('').map(ch => ch === '-' ? 'dash' : ch).join(', ');

class BookingStore {
  constructor(file) {
    this.file = file || null;
    this.bookings = []; this.waitlist = [];
    this.metrics = { calls: 0, afterHoursCalls: 0, bookingsMade: 0, afterHoursBookings: 0,
      cancellations: 0, waitlistJoined: 0, waitlistFilled: 0, dtmfLookups: 0 };
    if (this.file && fs.existsSync(this.file)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (Array.isArray(raw)) this.bookings = raw;
        else { this.bookings = raw.bookings || []; this.waitlist = raw.waitlist || [];
          this.metrics = { ...this.metrics, ...(raw.metrics || {}) }; }
      } catch (e) { console.error('booking store unreadable, starting empty:', e.message); }
    }
  }
  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(
      { bookings: this.bookings, waitlist: this.waitlist, metrics: this.metrics }, null, 2));
    fs.renameSync(tmp, this.file);
    console.log(JSON.stringify({ event: 'bookings_snapshot', count: this.bookings.length,
      waitlist: this.waitlist.filter(w => w.status === 'waiting').length }));
  }
  active() { return this.bookings.filter(b => b.status === 'booked'); }
  slotFree(date, time, durationMin, excludeCode) {
    const start = toMin(time);
    if (start + durationMin > CLOSE_HOUR * 60) return false;
    return !this.active().some(b => b.date === date && b.code !== excludeCode &&
      overlaps(start, durationMin, toMin(b.time), b.durationMin || 30));
  }
  availability(date, service, preferredTime, now = new Date()) {
    const d = parseDate(date);
    if (!d) return { error: 'Invalid date. Use YYYY-MM-DD.' };
    if (!OPEN_DAYS.includes(d.getUTCDay()))
      return { date, open: false, freeSlots: [], freeCount: 0, nearest: [],
        note: 'Closed Sundays and Mondays. Open Tuesday to Saturday, 9 to 6.',
        nextOpenDays: this.nextOpenDays(date, now) };
    const svc = findService(service) || SERVICES[0];
    const today = now.toISOString().slice(0, 10);
    const free = slotsForDay().filter(t => this.slotFree(date, t, svc.durationMin) &&
      !(date === today && toMin(t) <= now.getUTCHours() * 60 + now.getUTCMinutes()));
    let nearest = free.slice(0, 3);
    if (preferredTime && /^\d{2}:\d{2}$/.test(preferredTime))
      nearest = [...free].sort((a, b) =>
        Math.abs(toMin(a) - toMin(preferredTime)) - Math.abs(toMin(b) - toMin(preferredTime)))
        .slice(0, 3).sort();
    return { date, open: true, service: svc.id, freeSlots: free, freeCount: free.length,
      morning: free.filter(t => toMin(t) < 720).length,
      afternoon: free.filter(t => toMin(t) >= 720).length, nearest,
      ...(free.length ? {} : { note: 'Fully booked that day. Offer the waitlist or another day.',
        nextOpenDays: this.nextOpenDays(date, now) }) };
  }
  nextOpenDays(fromDate, now = new Date(), count = 3) {
    const out = []; let d = parseDate(fromDate);
    if (!d) return out;
    for (let i = 0; i < 14 && out.length < count; i++) {
      d = new Date(d.getTime() + 86400000);
      const iso = d.toISOString().slice(0, 10);
      if (!OPEN_DAYS.includes(d.getUTCDay())) continue;
      const svc = SERVICES[0];
      if (slotsForDay().some(t => this.slotFree(iso, t, svc.durationMin))) out.push(iso);
    }
    return out;
  }
  validateSlot(svc, date, time, now) {
    const d = parseDate(date);
    if (!d) return 'Invalid date. Use YYYY-MM-DD.';
    const today = now.toISOString().slice(0, 10);
    if (date < today) return 'That date is in the past.';
    // Booking horizon: a public line must not accept bookings years out
    // (store spam / nonsense). 60 days is generous for a barbershop.
    const horizon = new Date(now.getTime() + 60 * 86400000).toISOString().slice(0, 10);
    if (date > horizon) return 'We only book up to 60 days ahead. Please pick a nearer date.';
    if (!OPEN_DAYS.includes(d.getUTCDay())) return 'We are closed Sundays and Mondays.';
    if (!slotsForDay().includes(time)) return 'Appointments start every 30 minutes between 09:00 and 17:30.';
    if (toMin(time) + svc.durationMin > CLOSE_HOUR * 60) {
      const last = Math.floor((CLOSE_HOUR * 60 - svc.durationMin) / 30) * 30;
      return `A ${svc.name.toLowerCase()} takes ${svc.durationMin} minutes, so the last start is ` +
        `${String(Math.floor(last / 60)).padStart(2, '0')}:${String(last % 60).padStart(2, '0')}.`;
    }
    if (date === today && toMin(time) <= now.getUTCHours() * 60 + now.getUTCMinutes())
      return 'That time today has already passed.';
    return null;
  }
  newCode(prefix) {
    let code;
    do { code = prefix + '-' + String(crypto.randomInt(1000, 10000)); }
    while (this.bookings.some(b => b.code === code) || this.waitlist.some(w => w.code === code));
    return code;
  }
  book({ service, date, time, caller_name }, now = new Date(), opts = {}) {
    const svc = findService(service);
    if (!svc) return { error: `Unknown service. We offer: ${SERVICES.map(s => s.name).join(', ')}.` };
    const bad = this.validateSlot(svc, date, time, now);
    if (bad) return { error: bad };
    const name = cleanName(caller_name);
    if (!name) return { error: 'I need a name for the booking.' };
    if (!this.slotFree(date, time, svc.durationMin))
      return { error: 'That slot is taken.', nearest: this.availability(date, svc.id, time, now).nearest,
        waitlistAvailable: true };
    const booking = { code: this.newCode('FC'), service: svc.id, serviceName: svc.name,
      price: svc.price, durationMin: svc.durationMin, date, time, callerName: name,
      status: 'booked', createdAt: now.toISOString(), viaWaitlist: !!opts.viaWaitlist };
    this.bookings.push(booking);
    this.metrics.bookingsMade++;
    const h = now.getUTCHours();
    if (h < OPEN_HOUR || h >= CLOSE_HOUR || !OPEN_DAYS.includes(now.getUTCDay()))
      this.metrics.afterHoursBookings++;
    this.save();
    return { booked: true, ...booking, codeSpelled: spellCode(booking.code) };
  }
  get(code) {
    const c = normalizeCode(code);
    const b = this.bookings.find(x => x.code === c);
    if (b) return { ...b, codeSpelled: spellCode(b.code) };
    const w = this.waitlist.find(x => x.code === c);
    if (w) return { waitlist: true, ...w, codeSpelled: spellCode(w.code) };
    return { error: 'No booking found with that code. Please check the four digits and try again.' };
  }
  cancel(code, now = new Date()) {
    const b = this.bookings.find(x => x.code === normalizeCode(code));
    if (!b) return { error: 'No booking found with that code. Please check the four digits and try again.' };
    if (b.status === 'cancelled') return { error: 'That booking is already cancelled.' };
    b.status = 'cancelled'; this.metrics.cancellations++;
    const filled = this.promoteWaitlist(now);
    this.save();
    return { cancelled: true, code: b.code, date: b.date, time: b.time,
      ...(filled ? { waitlistFilled: filled } : {}) };
  }
  reschedule(code, newDate, newTime, now = new Date()) {
    const b = this.bookings.find(x => x.code === normalizeCode(code));
    if (!b || b.status !== 'booked')
      return { error: 'No active booking found with that code. Please check the four digits and try again.' };
    const svc = SERVICES.find(s => s.id === b.service) || SERVICES[0];
    const bad = this.validateSlot(svc, newDate, newTime, now);
    if (bad) return { error: bad };
    if (!this.slotFree(newDate, newTime, svc.durationMin, b.code))
      return { error: 'That slot is taken.',
        nearest: this.availability(newDate, svc.id, newTime, now).nearest, waitlistAvailable: true };
    b.date = newDate; b.time = newTime;
    const filled = this.promoteWaitlist(now);
    this.save();
    return { rescheduled: true, code: b.code, date: b.date, time: b.time, serviceName: b.serviceName,
      ...(filled ? { waitlistFilled: filled } : {}) };
  }
  joinWaitlist({ service, date, time, caller_name }, now = new Date()) {
    const svc = findService(service);
    if (!svc) return { error: `Unknown service. We offer: ${SERVICES.map(s => s.name).join(', ')}.` };
    const bad = this.validateSlot(svc, date, time, now);
    if (bad) return { error: bad };
    const name = cleanName(caller_name);
    if (!name) return { error: 'I need a name for the waitlist.' };
    const dup = this.waitlist.find(w => w.status === 'waiting' && w.date === date &&
      w.time === time && w.callerName.toLowerCase() === name.toLowerCase());
    if (dup) return { waitlisted: true, ...dup, duplicate: true,
      position: this.waitlist.filter(w => w.status === 'waiting' && w.date === date && w.time === time).length,
      codeSpelled: spellCode(dup.code) };
    if (this.waitlist.filter(w => w.status === 'waiting').length >= 200)
      return { error: 'The waitlist is full right now. Please try another day.' };
    if (this.slotFree(date, time, svc.durationMin))
      return { error: 'That slot is actually free — book it directly instead of waitlisting.' };
    const entry = { code: this.newCode('WL'), service: svc.id, serviceName: svc.name,
      date, time, callerName: name, status: 'waiting', createdAt: now.toISOString() };
    this.waitlist.push(entry); this.metrics.waitlistJoined++; this.save();
    const position = this.waitlist.filter(w => w.status === 'waiting' &&
      w.date === date && w.time === time).length;
    return { waitlisted: true, ...entry, position, codeSpelled: spellCode(entry.code) };
  }
  promoteWaitlist(now = new Date()) {
    for (const w of this.waitlist.filter(x => x.status === 'waiting')) {
      const svc = SERVICES.find(s => s.id === w.service) || SERVICES[0];
      if (this.validateSlot(svc, w.date, w.time, now)) continue;
      if (!this.slotFree(w.date, w.time, svc.durationMin)) continue;
      const r = this.book({ service: w.service, date: w.date, time: w.time,
        caller_name: w.callerName }, now, { viaWaitlist: true });
      if (r.booked) {
        w.status = 'filled'; w.bookingCode = r.code; this.metrics.waitlistFilled++;
        console.log(JSON.stringify({ event: 'waitlist_filled', waitlist: w.code, booking: r.code }));
        return { waitlistCode: w.code, bookingCode: r.code, date: w.date, time: w.time,
          callerName: w.callerName };
      }
    }
    return null;
  }
  recordCall({ afterHours } = {}) {
    this.metrics.calls++; if (afterHours) this.metrics.afterHoursCalls++; this.save();
  }
}
module.exports = { BookingStore, SERVICES, slotsForDay, findService, normalizeCode, spellCode,
  OPEN_DAYS, OPEN_HOUR, CLOSE_HOUR };
