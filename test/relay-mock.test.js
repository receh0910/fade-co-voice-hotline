'use strict';
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { createServer } = require('../server');

// Mock Conversation Relay session: setup -> prompt -> streamed text tokens.
test('mock relay session answers prices via tools, $0', async () => {
  const { server } = createServer({ ALLOW_UNSIGNED_WS: '1', BOOKINGS_FILE: '/tmp/fade-test-bookings.json' });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.ok, true); assert.equal(health.llm, 'fallback');
    const twiml = await (await fetch(`http://127.0.0.1:${port}/twiml`)).text();
    assert.match(twiml, /ConversationRelay/); assert.match(twiml, /wss:\/\//);

    const reply = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      let text = '';
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'setup', sessionId: 's1', callSid: 'CA-test', from: '+15550000000', to: '+15551111111' }));
        ws.send(JSON.stringify({ type: 'prompt', voicePrompt: 'How much is a haircut?', lang: 'en-US', last: true }));
      });
      ws.on('message', raw => {
        const m = JSON.parse(raw);
        if (m.type === 'text') { text += m.token; if (m.last) { ws.close(); resolve(text); } }
      });
      ws.on('error', reject);
      setTimeout(() => reject(new Error('timeout waiting for reply')), 5000);
    });
    assert.match(reply, /25 dollars/);
  } finally { server.close(); }
});
