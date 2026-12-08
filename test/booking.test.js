'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { BookingStore } = require('../src/store');
const { runTool } = require('../src/tools');
const { validateTwilioSignature, expectedSignature } = require('../src/security');
// 2026-12-08 is a Tuesday. 2026-12-12 Sat, 2026-12-13 Sun.
const NOW = new Date('2026-12-08T10:00:00Z');

test('book, lookup, reschedule, cancel', () => {
  const s = new BookingStore(null);
  const b = s.book({ service: 'haircut', date: '2026-12-12', time: '10:00', caller_name: 'Alex' }, NOW);
  assert.equal(b.booked, true); assert.match(b.code, /^FC-[0-9A-F]{4}$/); assert.equal(b.price, 25);
  assert.equal(s.get(b.code).callerName, 'Alex');
  assert.equal(s.book({ service: 'beard-trim', date: '2026-12-12', time: '10:00', caller_name: 'Sam' }, NOW).error, 'That slot is taken.');
  const r = s.reschedule(b.code, '2026-12-12', '11:30', NOW);
  assert.equal(r.rescheduled, true); assert.equal(s.get(b.code).time, '11:30');
  assert.equal(s.cancel(b.code).cancelled, true);
  assert.ok(s.availability('2026-12-12').freeSlots.includes('11:30'));
});
test('closed Sunday, past date, bad service/time rejected', () => {
  const s = new BookingStore(null);
  assert.match(s.book({ service: 'haircut', date: '2026-12-13', time: '10:00', caller_name: 'A' }, NOW).error, /closed/);
  assert.match(s.book({ service: 'haircut', date: '2026-12-01', time: '10:00', caller_name: 'A' }, NOW).error, /past/);
  assert.match(s.book({ service: 'massage', date: '2026-12-12', time: '10:00', caller_name: 'A' }, NOW).error, /Unknown service/);
  assert.match(s.book({ service: 'haircut', date: '2026-12-12', time: '10:15', caller_name: 'A' }, NOW).error, /30 minutes/);
  assert.equal(s.availability('2026-12-13').open, false);
});
test('tools dispatch', () => {
  const s = new BookingStore(null);
  assert.equal(runTool(s, 'get_services').services.length, 4);
  assert.ok(runTool(s, 'get_availability', { date: '2026-12-12' }).freeSlots.length > 0);
});
test('twilio signature validation', () => {
  const sig = expectedSignature('token123', 'wss://example.com/ws');
  assert.equal(validateTwilioSignature('token123', sig, 'wss://example.com/ws'), true);
  assert.equal(validateTwilioSignature('token123', sig, 'wss://evil.example/ws'), false);
  assert.equal(validateTwilioSignature('', sig, 'wss://example.com/ws'), false);
});
