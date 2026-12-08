'use strict';
// Text-only simulator: iterate prompts/tools with no Twilio call cost.
// Usage: node test/text-sim.js   (uses Groq if GROQ_API_KEY set, else mock)
const readline = require('readline');
const { BookingStore } = require('../src/store');
const { Llm } = require('../src/llm');
const { GREETING } = require('../src/prompts');
const store = new BookingStore(null);
const llm = new Llm(store);
const history = [];
console.log('Maya:', GREETING);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'You: ' });
rl.prompt();
rl.on('line', async line => {
  if (!line.trim()) return rl.prompt();
  history.push({ role: 'user', content: line });
  process.stdout.write('Maya: ');
  await llm.reply(history, t => process.stdout.write(t));
  console.log(); rl.prompt();
});
