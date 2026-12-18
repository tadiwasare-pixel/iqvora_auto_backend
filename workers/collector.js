const sleep = ms => new Promise(r => setTimeout(r, ms));

async function wikipedia(topic) {
  const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(topic)}`;
  const r = await fetch(url, { headers: { 'User-Agent': 'IqvoraEducationalResearch/1.0 (contact: admin@example.com)' } });
  if (!r.ok) throw new Error(`Wikipedia returned ${r.status}`);
  const d = await r.json();
  return d.extract ? { text: d.extract, url: d.content_urls?.desktop?.page || url } : null;
}
async function duckDuckGo(topic) {
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(topic)}&format=json&no_html=1&skip_disambig=1`;
  const r = await fetch(url, { headers: { 'User-Agent': 'IqvoraEducationalResearch/1.0' } });
  if (!r.ok) throw new Error(`DuckDuckGo returned ${r.status}`);
  const d = await r.json();
  const text = [d.AbstractText, ...(d.RelatedTopics || []).map(x => x.Text).filter(Boolean)].filter(Boolean).join('\n');
  return text ? { text: text.slice(0, 7000), url: d.AbstractURL || url } : null;
}
async function openAICompatible(base, key, model, topic, context, extraHeaders = {}) {
  const r = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify({
      model, temperature: 0.2,
      messages: [
        { role: 'system', content: 'You create accurate,Use only the supplied evidence, clearly state uncertainty, and do not invent citations. Return JSON with question and answer fields.' },
        { role: 'user', content: `Topic: ${topic}\nEvidence:\n${context}\nCreate one useful study question and a detailed but clear answer. Return JSON only.` }
      ]
    })
  });
  if (!r.ok) throw new Error(`${model} API returned ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const d = await r.json();
  const raw = d.choices?.[0]?.message?.content || '';
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('AI response did not contain JSON.');
  return JSON.parse(match[0]);
}
async function gemini(key, topic, context) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${key}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: `Create one educational question and answer for "${topic}" using only this evidence:\n${context}\nReturn JSON only: {"question":"...","answer":"..."}` }] }] })
  });
  if (!r.ok) throw new Error(`Gemini returned ${r.status}`);
  const d = await r.json();
  const raw = d.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Gemini did not return JSON.');
  return JSON.parse(match[0]);
}
export async function collectTopic(topic, keys) {
  const sources = [];
  const evidence = [];
  for (const fn of [wikipedia, duckDuckGo]) {
    try {
      const result = await fn(topic);
      if (result?.text) { evidence.push(result.text); sources.push(result.url); }
    } catch {}
    await sleep(250);
  }
  if (!evidence.length) throw new Error('No source evidence found. Topic marked failed; retry after checking sources.');
  const context = evidence.join('\n\n').slice(0, 12000);
  const order = (process.env.AI_PROVIDER_ORDER || 'gemini,groq,openrouter').split(',').map(x => x.trim());
  const errors = [];
  for (const provider of order) {
    try {
      let result;
      if (provider === 'gemini' && keys.gemini) result = await gemini(keys.gemini, topic, context);
      else if (provider === 'groq' && keys.groq) result = await openAICompatible('https://api.groq.com/openai/v1', keys.groq, 'llama-3.3-70b-versatile', topic, context);
      else if (provider === 'openrouter' && keys.openrouter) result = await openAICompatible('https://openrouter.ai/api/v1', keys.openrouter, 'openrouter/auto', topic, context, { 'HTTP-Referer': 'https://iqvora.example', 'X-Title': 'IQVORA' });
      else continue;
      if (!result.question || !result.answer) throw new Error('AI output missing question or answer.');
      return { question: String(result.question), answer: String(result.answer), sources, providers: [provider] };
    } catch (e) { errors.push(`${provider}: ${e.message}`); }
  }
  throw new Error(errors.join(' | ') || 'No AI provider configured. Add a Gemini, Groq or OpenRouter key.');
}
