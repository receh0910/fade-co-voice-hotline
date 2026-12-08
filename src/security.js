'use strict';
const crypto = require('crypto');
// Twilio request signature: HMAC-SHA1(authToken, url + sorted POST params), base64.
// For the Conversation Relay WebSocket handshake there are no POST params,
// so the signed string is just the full wss/https URL Twilio connected to.
function expectedSignature(authToken, url, params = {}) {
  let data = url;
  for (const k of Object.keys(params).sort()) data += k + params[k];
  return crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64');
}
function validateTwilioSignature(authToken, signature, url, params = {}) {
  if (!authToken || !signature) return false;
  const expected = expectedSignature(authToken, url, params);
  const a = Buffer.from(expected), b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
module.exports = { expectedSignature, validateTwilioSignature };
