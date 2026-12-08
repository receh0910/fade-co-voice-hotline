'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const { BookingStore } = require('../src/store');
const { handleRelay } = require('../src/relay');
const { expectedSignature } = require('../src/security');
const { createServer } = require('../server');
// 2026-12-08 Tue. NOW = 10am US Eastern.
const NOW = new Date('2026-12-08T15:00:00Z');

test('booking horizon: nothing booked more than 60 days out', () => {
  const s = new BookingStore(null);
  assert.match(s.book({ service: 'haircut', date: '2027-06-01', time: '10:00', caller_name: 'A' }, NOW).error, /60 days/);
  assert.match(s.joinWaitlist({ service: 'haircut', date: '2027-06-01', time: '10:00', caller_name: 'A' }, NOW).error, /60 days/);
});

test('stored names are sanitised (no markup/control payloads)', () => {
  const s = new BookingStore(null);
  const b = s.book({ service: 'haircut', date: '2026-12-12', time: '10:00',
    caller_name: '  Al<script>ex\u0007  ' }, NOW);
  assert.equal(b.booked, true);
  assert.ok(!/[<>\u0000-\u001f]/.test(b.callerName), b.callerName);
});

test('waitlist: duplicates deduped, total waiting capped', () => {
  const s = new BookingStore(null);
  s.book({ service: 'haircut', date: '2026-12-12', time: '10:00', caller_name: 'Alex' }, NOW);
  const w1 = s.joinWaitlist({ service: 'haircut', date: '2026-12-12', time: '10:00', caller_name: 'Sam' }, NOW);
  const w2 = s.joinWaitlist({ service: 'haircut', date: '2026-12-12', time: '10:00', caller_name: 'sam' }, NOW);
  assert.equal(w2.duplicate, true); assert.equal(w2.code, w1.code);
  assert.equal(s.waitlist.filter(w => w.status === 'waiting').length, 1);
  for (let i = 0; i < 199; i++)
    s.joinWaitlist({ service: 'haircut', date: '2026-12-12', time: '10:00', caller_name: 'W' + i }, NOW);
  assert.match(s.joinWaitlist({ service: 'haircut', date: '2026-12-12', time: '10:00', caller_name: 'Overflow' }, NOW).error, /full/);
});

async function withServer(env, fn) {
  const { server, store } = createServer({ BOOKINGS_FILE: '/tmp/fade-sec-' + Date.now() + Math.random() + '.json', ...env });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try { return await fn(server.address().port, store); }
  finally { server.close(); }
}

test('webhook signature: unsigned /twiml rejected, signed accepted', async () => {
  await withServer({ TWILIO_AUTH_TOKEN: 'test-token', PUBLIC_BASE_URL: 'https://example.com' }, async port => {
    const unsigned = await fetch(`http://127.0.0.1:${port}/twiml`, { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'CallSid=CA1' });
    assert.equal(unsigned.status, 403);
    const sig = expectedSignature('test-token', 'https://example.com/twiml', { CallSid: 'CA1' });
    const signed = await fetch(`http://127.0.0.1:${port}/twiml`, { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig },
      body: 'CallSid=CA1' });
    assert.equal(signed.status, 200);
    assert.match(await signed.text(), /ConversationRelay/);
  });
});

test('websocket fails closed when deployed without auth token', async () => {
  await withServer({ PUBLIC_BASE_URL: 'https://example.com' }, async port => {
    const err = await new Promise(resolve => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on('open', () => resolve(null));
      ws.on('error', e => resolve(e));
    });
    assert.ok(err && /403/.test(err.message), String(err));
  });
});

test('websocket accepts a correctly signed handshake', async () => {
  await withServer({ TWILIO_AUTH_TOKEN: 'test-token', PUBLIC_BASE_URL: 'https://example.com' }, async port => {
    const sig = expectedSignature('test-token', 'wss://example.com/ws');
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { 'X-Twilio-Signature': sig } });
      ws.on('open', () => { ws.close(); resolve(); });
      ws.on('error', reject);
    });
  });
});

test('concurrent call cap refuses extra sessions', async () => {
  await withServer({ ALLOW_UNSIGNED_WS: '1', MAX_CONCURRENT_CALLS: '1' }, async port => {
    const first = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((res, rej) => { first.on('open', res); first.on('error', rej); });
    const err = await new Promise(resolve => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.on('open', () => resolve(null));
      ws.on('error', e => resolve(e));
    });
    assert.ok(err && /503/.test(err.message), String(err));
    first.close();
  });
});

function fakeWs() {
  const ws = new EventEmitter();
  ws.OPEN = 1; ws.readyState = 1; ws.sent = [];
  ws.send = raw => ws.sent.push(JSON.parse(raw));
  ws.close = () => { ws.readyState = 3; ws.emit('close'); };
  return ws;
}
const stubLlm = { reply: async (h, cb) => { cb('Okay.'); return 'Okay.'; } };

test('relay: keypad code guessing is capped per call', async () => {
  const store = new BookingStore(null);
  const ws = fakeWs();
  handleRelay(ws, { llm: stubLlm, store, silenceMs: 60000 });
  const key = digits => { for (const d of digits)
    ws.emit('message', JSON.stringify({ type: 'dtmf', digit: d })); };
  for (let i = 0; i < 5; i++) key('20000#');
  key('2');
  const texts = ws.sent.filter(m => m.type === 'text').map(m => m.token).join(' ');
  assert.match(texts, /Too many incorrect codes/);
  ws.close();
});

test('relay: max turns and max duration end the call politely', async () => {
  const store = new BookingStore(null);
  const ws = fakeWs();
  handleRelay(ws, { llm: stubLlm, store, silenceMs: 60000, maxTurns: 2, maxCallMs: 60000 });
  for (let i = 0; i < 3; i++) {
    ws.emit('message', JSON.stringify({ type: 'prompt', voicePrompt: 'hi', last: true }));
    await new Promise(r => setTimeout(r, 10));
  }
  assert.ok(ws.sent.some(m => m.type === 'end' && /max_turns/.test(m.handoffData)));
  const ws2 = fakeWs();
  handleRelay(ws2, { llm: stubLlm, store, silenceMs: 60000, maxCallMs: 30 });
  await new Promise(r => setTimeout(r, 80));
  assert.ok(ws2.sent.some(m => m.type === 'end' && /max_duration/.test(m.handoffData)));
});
