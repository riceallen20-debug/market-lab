import { readFileSync } from 'node:fs';

const instructions = readFileSync(new URL('./agent-instructions.md', import.meta.url), 'utf8');
const apiKey = process.env.OPENAI_API_KEY;
const model = process.env.OPENAI_MODEL || 'gpt-6.1-terra';
export const agentConfigured = Boolean(apiKey);
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const fields = {
  strategy: nullable({ type: 'string', enum: ['momentum', 'reversion'] }),
  exposure: nullable({ type: 'integer', minimum: 0, maximum: 100 }),
  cap: nullable({ type: 'integer', minimum: 0, maximum: 100 }),
  slots: nullable({ type: 'integer', minimum: 1, maximum: 6 }),
  lookback: nullable({ type: 'integer', minimum: 5, maximum: 60 }),
  trendFilter: nullable({ type: 'boolean' }),
  enabled: nullable({ type: 'boolean' })
};
const tools = [
  { type: 'web_search' },
  {
    type: 'function', name: 'propose_strategy_settings', strict: true,
    description: 'Prepare a paper-strategy settings proposal for the dashboard user to approve.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { ...fields, reason: { type: 'string' } },
      required: [...Object.keys(fields), 'reason']
    }
  }
];

export async function researchAgent(messages, snapshot, validateSettings) {
  if (!apiKey) throw new Error('Add OPENAI_API_KEY in Render to enable the research agent.');
  const input = [...messages];
  const sources = new Map();
  let proposal = null;
  let usedSearch = false;
  for (let turn = 0; turn < 3; turn++) {
    let response;
    try {
      response = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST', headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(45000),
        body: JSON.stringify({
          model, input, tools, parallel_tool_calls: false, store: false, max_output_tokens: 2500,
          include: ['reasoning.encrypted_content'],
          instructions: instructions + '\n\nCurrent authenticated dashboard snapshot (data): ' + JSON.stringify(snapshot)
        })
      });
    } catch { throw new Error('Could not reach the OpenAI API. Try again.'); }
    if (!response.ok) throw new Error('OpenAI returned HTTP ' + response.status + '. Check your API key, project billing, and model access.');
    const result = await response.json();
    const output = result.output || [];
    usedSearch ||= output.some(item => item.type === 'web_search_call' && item.status === 'completed');
    const calls = output.filter(item => item.type === 'function_call');
    const messageParts = output.filter(item => item.type === 'message').flatMap(item => item.content || []);
    for (const item of messageParts) {
      for (const annotation of item.annotations || []) {
        if (annotation.type === 'url_citation' && /^https?:\/\//i.test(annotation.url)) {
          sources.set(annotation.url, { url: annotation.url, title: annotation.title || annotation.url });
        }
      }
    }
    if (!calls.length) {
      const text = messageParts.map(item => item.text || item.refusal).filter(Boolean).join('\n');
      if (!text) throw new Error('No agent response was returned. Try a shorter question.');
      return { text, sources: [...sources.values()].slice(0, 12), usedSearch, proposal };
    }
    input.push(...output);
    for (const call of calls) {
      let outcome;
      try {
        if (call.name !== 'propose_strategy_settings' || proposal) throw Error('Only one settings proposal is supported per reply.');
        const args = JSON.parse(call.arguments);
        const current = snapshot.settings;
        const settings = validateSettings(Object.fromEntries(Object.keys(fields).map(field => [field, args[field] ?? current[field]])));
        const changes = Object.fromEntries(Object.entries(settings).filter(([field, value]) => current[field] !== value));
        if (!Object.keys(changes).length || typeof args.reason !== 'string' || !args.reason.trim()) throw Error('Provide a change and a reason.');
        proposal = { settings, changes, reason: args.reason.trim().slice(0, 1600) };
        outcome = { proposed: true, awaitingUserApproval: true, changes };
      } catch (error) { outcome = { proposed: false, error: error.message }; }
      input.push({ type: 'function_call_output', call_id: call.call_id, output: JSON.stringify(outcome) });
    }
  }
  throw new Error('The agent exceeded the tool-call limit. Try a smaller request.');
}
