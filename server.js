'use strict';
const http = require('http');
const path = require('path');
const express = require('express');
const { WebSocketServer } = require('ws');
const { BookingStore } = require('./src/store');
const { Llm } = require('./src/llm');
const { handleRelay } = require('./src/relay');
const { GREETING } = require('./src/prompts');
const { validateTwilioSignature } = require('./src/security');

const xmlEscape = s => String(s).replace(/[<>&"']/g,
  c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

function createServer(env = process.env) {
  const store = new BookingStore(env.BOOKINGS_FILE || path.join(__dirname, 'data', 'bookings.json'));
  const llm = new Llm(store, env);
  const app = express();
  app.disable('x-powered-by');
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));
  // Webhook signature guard: active whenever an auth token is configured
  // (production). Local mock tests set ALLOW_UNSIGNED_WS=1 and no token.
  const deployed = !!(env.PUBLIC_BASE_URL || env.NODE_ENV === 'production' || env.ALTARE === '1');
  const publicBase = host => (env.PUBLIC_BASE_URL || env.ALTARE_URL || `https://${host}`).replace(/\/$/, '');
  const guardWebhook = (req, res, next) => {
    if (!env.TWILIO_AUTH_TOKEN || env.ALLOW_UNSIGNED_WS === '1') return next();
    const host = String(req.get('host') || 'localhost').replace(/[^A-Za-z0-9.\-:]/g, '');
    const base = publicBase(host);
    const params = req.method === 'POST' ? (req.body || {}) : {};
    if (!validateTwilioSignature(env.TWILIO_AUTH_TOKEN,
        req.get('x-twilio-signature'), base + req.path, params)) {
      console.error('Rejected unsigned/invalid webhook', req.path);
      return res.status(403).type('text/plain').send('Forbidden');
    }
    return next();
  };

  app.get('/health', (req, res) => res.json({ ok: true, service: 'fade-co-voice-hotline',
    llm: llm.apiKey ? 'groq' : 'fallback' }));
  // Aggregate-only impact metrics (no names/codes): after-hours rescue,
  // waitlist auto-fills. This is the demo/presentation evidence surface.
  app.get('/metrics', (req, res) => res.json({ service: 'fade-co-voice-hotline',
    ...store.metrics, activeBookings: store.active().length,
    waitingNow: store.waitlist.filter(w => w.status === 'waiting').length }));

  app.all('/twiml', guardWebhook, (req, res) => {
    const host = String(req.get('host') || 'localhost').replace(/[^A-Za-z0-9.\-:]/g, '');
    const base = publicBase(host);
    const wsUrl = base.replace(/^http/, 'ws') + '/ws';
    res.type('text/xml').send(
      `<?xml version="1.0" encoding="UTF-8"?>\n<Response><Connect action="${xmlEscape(base)}/connect_action">` +
      `<ConversationRelay url="${xmlEscape(wsUrl)}" welcomeGreeting="${xmlEscape(GREETING)}" ` +
      `ttsProvider="ElevenLabs" voice="UgBBYS2sOqTuMpoF3BR0-v4" transcriptionProvider="Deepgram" language="en-US" interruptible="true"/>` +
      `</Connect></Response>`);
  });
  app.post('/connect_action', guardWebhook, (req, res) =>
    res.type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response/>'));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  let activeCalls = 0;
  const maxConcurrent = Math.max(1, Number(env.MAX_CONCURRENT_CALLS) || 5);
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/ws') return socket.destroy();
    // Fail closed when deployed: a missing auth token must never silently
    // open the line to unsigned WebSockets. Unsigned is local-mock only.
    const allowUnsigned = env.ALLOW_UNSIGNED_WS === '1' || (!env.TWILIO_AUTH_TOKEN && !deployed);
    if (!allowUnsigned && !env.TWILIO_AUTH_TOKEN) {
      console.error('Refusing WebSocket: deployed without TWILIO_AUTH_TOKEN');
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy();
    }
    if (!allowUnsigned) {
      const base = publicBase(req.headers.host);
      const fullUrl = base.replace(/^http/, 'ws') + req.url;
      if (!validateTwilioSignature(env.TWILIO_AUTH_TOKEN, req.headers['x-twilio-signature'], fullUrl)) {
        console.error('Rejected unsigned/invalid WebSocket handshake');
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy();
      }
    }
    if (activeCalls >= maxConcurrent) {
      console.error('Refusing WebSocket: concurrent call cap reached');
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return socket.destroy();
    }
    activeCalls++;
    wss.handleUpgrade(req, socket, head, ws => {
      ws.on('close', () => { activeCalls--; });
      handleRelay(ws, { llm, store });
    });
  });
  return { server, store, llm, app };
}

if (require.main === module) {
  const port = process.env.PORT || 3000;
  createServer().server.listen(port, '0.0.0.0', () => console.log(`Fade & Co. hotline listening on ${port}`));
}
module.exports = { createServer };
