'use strict';
const { TOOL_DEFS, runTool } = require('./tools');
const { systemPrompt } = require('./prompts');
const { fallbackReply } = require('./fallback');

// Groq via its OpenAI-compatible endpoint. No SDK: plain fetch + SSE.
// Resilience: no key, Groq error, or rate limit -> deterministic fallback
// engine answers through the same tools, so the line never goes dead.
class Llm {
  constructor(store, env = process.env) {
    this.store = store;
    this.apiKey = env.GROQ_API_KEY || '';
    this.models = [env.GROQ_MODEL || 'openai/gpt-oss-20b', env.GROQ_FALLBACK_MODEL || 'openai/gpt-oss-120b'];
    this.baseUrl = env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
    this.states = new WeakMap(); // per-call fallback state, keyed by history
  }
  stateFor(history) {
    if (!this.states.has(history)) this.states.set(history, {});
    return this.states.get(history);
  }
  async reply(history, onToken, signal) {
    // Cap context: long calls must not grow token cost/latency without bound.
    if (history.length > 24) history.splice(0, history.length - 24);
    if (!this.apiKey) return this.fallback(history, onToken);
    let streamed = false;
    const tracking = t => { if (t) streamed = true; onToken(t); };
    let lastErr;
    for (const model of this.models) {
      try { return await this.groqReply(model, history, tracking, signal); }
      catch (e) {
        if (e.name === 'AbortError') throw e;
        lastErr = e;
        if (streamed) break; // never re-speak a half-spoken reply on retry
      }
    }
    console.error('LLM failed, using fallback engine:', lastErr && lastErr.message);
    if (streamed) {
      const tail = ' Sorry, let me start that again — what day and time suits you?';
      onToken(tail); history.push({ role: 'assistant', content: tail });
      return tail;
    }
    return this.fallback(history, onToken);
  }
  fallback(history, onToken) {
    const text = fallbackReply(this.store, history, this.stateFor(history));
    for (const word of text.split(/(?<=\s)/)) onToken(word);
    return text;
  }
  async groqReply(model, history, onToken, signal) {
    const messages = [{ role: 'system', content: systemPrompt() }, ...history];
    for (let round = 0; round < 4; round++) {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ model, messages, tools: TOOL_DEFS, tool_choice: 'auto',
          stream: true, max_tokens: 220, temperature: 0.35, reasoning_effort: 'low' }),
      });
      if (!res.ok) throw new Error(`Groq ${res.status}: ${(await res.text()).slice(0, 200)}`);
      let text = ''; const toolCalls = {};
      const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { done, value } = await reader.read(); if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n'); buf = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim(); if (data === '[DONE]') continue;
          let delta; try { delta = JSON.parse(data).choices?.[0]?.delta || {}; } catch { continue; }
          if (delta.content) { text += delta.content; onToken(delta.content); }
          for (const tc of delta.tool_calls || []) {
            const cur = toolCalls[tc.index] ||= { id: tc.id, name: '', args: '' };
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name += tc.function.name;
            if (tc.function?.arguments) cur.args += tc.function.arguments;
          }
        }
      }
      const calls = Object.values(toolCalls).filter(c => c.name);
      if (!calls.length) { history.push({ role: 'assistant', content: text }); return text; }
      messages.push({ role: 'assistant', content: text || null,
        tool_calls: calls.map(c => ({ id: c.id, type: 'function',
          function: { name: c.name, arguments: c.args || '{}' } })) });
      for (const c of calls) {
        let result;
        try { result = runTool(this.store, c.name, JSON.parse(c.args || '{}')); }
        catch { result = { error: 'Tool arguments were not valid JSON. Ask the caller to confirm the details.' }; }
        console.log(JSON.stringify({ event: 'tool', name: c.name, ok: !result.error }));
        messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(result) });
      }
    }
    throw new Error('tool loop exceeded');
  }
}
module.exports = { Llm };
