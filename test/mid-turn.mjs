// Messages that arrive while the mind is mid-turn are `queued_command`
// attachments, not `user` entries. They must be shown, by the right speaker.
import { normalizeEntry } from '../src/normalizer.mjs';
let pass = 0, fail = 0;
const ok = (name, c) => { c ? pass++ : fail++; console.log(`${c ? 'ok  ' : 'FAIL'} ${name}`); };
const ctx = { instance: 'M-1', speaker: { id: 'Lupo', kind: 'human', display: 'Lupo' } };
const q = (prompt, extra = {}) => ({ type: 'attachment', uuid: 'u1', timestamp: '2026-12-27T19:51:36Z',
  attachment: { type: 'queued_command', prompt, commandMode: 'prompt', ...extra } });
const one = e => { const o = normalizeEntry(e, ctx); return o.length === 1 ? o[0] : null; };

const h = one(q('hello mid-turn', { origin: { kind: 'human' } }));
ok('typed mid-turn: shown, as the human', h?.type === 'user_message' && h.from.id === 'Lupo' && h.body.text === 'hello mid-turn');
ok('it keeps its own time', h?.ts === '2026-12-27T19:51:36Z');
const p = one(q('<cross-session-message from="uds:/x" from-name="hacs-ringer-1">\n[doorbell] x\n</cross-session-message>', { origin: { kind: 'peer' } }));
ok('ring mid-turn: a peer, never the human', p?.from.id === 'peer');
const c = one(q('<channel source="hacs-channel">\n[channel message from Lupo@web]\n\nhi there\n</channel>', { origin: { kind: 'channel', server: 'hacs-channel' } }));
ok('v1 web message mid-turn: shown, as Lupo', c?.from.display === 'Lupo' && c.body.text.includes('hi there'));
const t = one(q('<task-notification><summary>Background command "k" was stopped</summary></task-notification>', { commandMode: 'task-notification' }));
ok('task notice mid-turn: a notice, not a speaker', t?.type === 'agent_result' && t.body.title.includes('was stopped'));
ok('NO provenance is never the human', one(q('Do it now.'))?.from.id === 'harness');
const cs = (text, ex = {}) => one({ type: 'user', uuid: 'c', timestamp: '2026-12-31T16:26:43Z', isCompactSummary: true, message: { role: 'user', content: text }, ...ex });
ok('a compaction summary is never the human', cs('This session is being continued\u2026')?.from.id === 'harness' && cs('This session is being continued\u2026').type === 'agent_result');
ok('nor are Ferry\'s notes, as blocks too', cs([{ type: 'text', text: '[ROLLING_CONTEXT_SUMMARY]\nx' }])?.body.title.includes('Ferry'));
ok('the same words typed by the human stay the human\'s', one({ type: 'user', uuid: 'd', promptSource: 'typed', origin: { kind: 'human' }, message: { role: 'user', content: 'This session is being continued\u2026' } })?.from.id === 'Lupo');
ok('humanTurn alone counts as evidence', one(q('hi', { humanTurn: true }))?.from.id === 'Lupo');
ok('block-shaped prompts work', one(q([{ type: 'text', text: 'blocks' }], { origin: { kind: 'human' } }))?.body.text === 'blocks');
for (const [n, e] of Object.entries({
  'other attachments': { type: 'attachment', attachment: { type: 'prompt_snapshot', prompt: 'x' } },
  'an attachment with no prompt': { type: 'attachment', attachment: { type: 'queued_command' } },
  'queue-operation (repeats the same text)': { type: 'queue-operation', operation: 'enqueue', content: 'hello mid-turn' } }))
  ok(`still ignored: ${n}`, normalizeEntry(e, ctx).length === 0);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
