'use strict';
const { SERVICES } = require('./store');

const TOOL_DEFS = [
  { type: 'function', function: { name: 'get_services', description: 'List services, prices and durations.', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'get_availability', description: 'Check free slots for a date. Returns a voice-sized summary: freeCount, morning/afternoon counts, and the 3 nearest slots to preferred_time. Never read a long slot list aloud; offer at most 3 times.', parameters: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD' }, service: { type: 'string' }, preferred_time: { type: 'string', description: 'HH:MM 24h the caller asked for, if any' } }, required: ['date'] } } },
  { type: 'function', function: { name: 'book_appointment', description: 'Book an appointment. ONLY call after the caller has heard service, date, time and name read back and said yes.', parameters: { type: 'object', properties: { service: { type: 'string' }, date: { type: 'string' }, time: { type: 'string', description: 'HH:MM 24h' }, caller_name: { type: 'string' } }, required: ['service', 'date', 'time', 'caller_name'] } } },
  { type: 'function', function: { name: 'join_waitlist', description: 'Join the waitlist for a taken slot. If that slot frees up, the first waiter is auto-booked into it. Offer this whenever the requested slot is taken.', parameters: { type: 'object', properties: { service: { type: 'string' }, date: { type: 'string' }, time: { type: 'string' }, caller_name: { type: 'string' } }, required: ['service', 'date', 'time', 'caller_name'] } } },
  { type: 'function', function: { name: 'get_booking', description: 'Look up a booking (FC code) or waitlist entry (WL code). If a waitlist entry was filled, it returns the new booking code.', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } } },
  { type: 'function', function: { name: 'cancel_appointment', description: 'Cancel a booking by confirmation code. Only after the caller confirms.', parameters: { type: 'object', properties: { code: { type: 'string' } }, required: ['code'] } } },
  { type: 'function', function: { name: 'reschedule_appointment', description: 'Move a booking to a new date/time. Only after the caller confirms the new slot.', parameters: { type: 'object', properties: { code: { type: 'string' }, new_date: { type: 'string' }, new_time: { type: 'string' } }, required: ['code', 'new_date', 'new_time'] } } },
];

function runTool(store, name, args = {}) {
  switch (name) {
    case 'get_services': return { services: SERVICES, hours: 'Tuesday to Saturday, 9am to 6pm. Closed Sunday and Monday.' };
    case 'get_availability': return store.availability(args.date, args.service, args.preferred_time);
    case 'book_appointment': return store.book(args);
    case 'join_waitlist': return store.joinWaitlist(args);
    case 'get_booking': return store.get(args.code);
    case 'cancel_appointment': return store.cancel(args.code);
    case 'reschedule_appointment': return store.reschedule(args.code, args.new_date, args.new_time);
    default: return { error: `Unknown tool ${name}` };
  }
}
module.exports = { TOOL_DEFS, runTool };
