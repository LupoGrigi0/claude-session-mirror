// "What does this mind have in front of it?" — docs/SHIP-CARD-context-view.md.
// The server half against a stub Observatory, and the page's pure rules. The
// thing under test everywhere: not knowing is never drawn as "has it".
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import http from 'node:http';
import { ContextView, LineMap, edgeLine, ownNotes, findPointer, sameTranscript } from '../src/context.mjs';
const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const { ctxState, ctxLines } = new Function(html.split('/* CTX-PURE-BEGIN */')[1].split('/* CTX-PURE-END */')[0] + '; return { ctxState, ctxLines };')();
let pass = 0, fail = 0;
const ok = (n, c, got) => { c ? pass++ : fail++; console.log(`${c ? 'ok  ' : 'FAIL'} ${n}${c || got === undefined ? '' : '  got ' + JSON.stringify(got)}`); };

// --- a small session: compaction at line 3, Ferry's cut at the tool result on line 8, one plain-text reply archived after it
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-')); const file = path.join(dir, 's.jsonl');
const T = i => `2026-12-27T10:00:${String(i).padStart(2, '0')}.000Z`;
const u = (i, text) => ({ type: 'user', uuid: 'u' + i, timestamp: T(i), message: { role: 'user', content: text } });
const a = (i, ...content) => ({ type: 'assistant', uuid: 'u' + i, timestamp: T(i), message: { role: 'assistant', content } });
const text = t => ({ type: 'text', text: t });
const rows = [u(1, 'before the compaction'), a(2, text('an old answer')), { type: 'system', subtype: 'compact_boundary', uuid: 'u3', timestamp: T(3) },
  u(4, 'after the compaction'), a(5, text('first   answer\nin two lines')), u(6, 'please run it'), a(7, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }),
  { type: 'user', uuid: 'u8', timestamp: T(8), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] } },
  a(9, text('It is done, and this was archived too')), u(10, 'a new question'),
  { type: 'attachment', uuid: 'u11', timestamp: T(11), attachment: { type: 'queued_command', prompt: 'sent while busy', origin: { kind: 'human' } } }, a(12, text('a new answer'))];
fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
const F = 'archive_20261227.jsonl', E = (line, role, gist, seq = null) => ({ file: F, line, role, gist, seq, private: gist === null, tokens_estimate: 9, pointer: `${F}#L${line}`, fetch: `/x/ferry-fetch '${F}#L${line}'` });
const entries = [E(1, 'user', 'after the compaction'), E(2, 'assistant', 'first answer in two lines'), E(3, 'user', 'please run it'), E(4, 'assistant', '[tool_use: Bash]', 7), E(5, 'user', '[tool_result] done', 8), E(6, 'system', 'a reminder'), E(7, 'assistant', 'It is done, and this was')];
const rowsOf0 = ns => ns.map(n => ({ line: n, ms: 1 }));
const S = 'ferry-observatory.v3', sec = i => Date.parse(T(i)) / 1000;
const good = { window: { schema: S, generated_at: 1, source: { state: 'ok' }, start_after_seq: 8, layers: [9, 10, 12].map(i => ({ seq: i, ts: sec(i) })) },
  archive: { schema: S, entries }, tags: { schema: S, tags_view: { state: 'absent', pins: [] } }, series: { curations: [{ t: sec(12), turns: 7 }] } };
let answers = good, hang = false;
const srv = http.createServer((q, r) => { if (hang) return r.destroy(); const v = answers[q.url.split('/').pop()]; r.writeHead(v ? 200 : 404, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(v || {})); });
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${srv.address().port}`;
const view = (o = {}) => new ContextView({ transcript: () => file, observatory: () => url, who: { instance: 'M', speaker: { id: 'Lupo', kind: 'human', display: 'Lupo' } }, ...o });

// --- the good answer
const v = view(), c = await v.now();
ok('good answer', c.state === 'ok', c);
ok('the cut moves past plain text Ferry archived after the last tool call', c.start_line === 9, c.start_line);
ok('counts messages, mid-turn ones too', c.messages.in_context === 3 && c.messages.all === 9, c.messages);
const lines = await v.lines([...rows.map(r => r.uuid), 'nowhere']);
ok('a message we have no line for is null', lines.nowhere === null && lines.u4 === 4);
const st = i => ctxState({ type: 'text', source_uuid: 'u' + i }, lines['u' + i], c);
ok('states along the session', [1, 2, 4, 5, 9, 10, 11, 12].map(st).join() === 'compacted,compacted,moved,moved,moved,in,in,in', [1, 2, 4, 5, 9, 10, 11, 12].map(st));
ok('pointer: exact by words, across line breaks', (await v.pointer('u5'))?.pointer === `${F}#L2`);
ok('pointer: exact by tool id', (await v.pointer('u7'))?.exact === true && (await v.pointer('u7')).pointer === `${F}#L4`);
ok('no pointer for what is still in context', await v.pointer('u10') === null);
const twins = entries.map(e => e.line <= 3 ? { ...e, gist: 'the same words', role: 'user', seq: e.line === 1 ? 4 : e.line === 3 ? 6 : null } : e);
v.map.words.set(5, { role: 'user', text: 'the same words' });
ok('pointer: two candidates is a range, not a guess', findPointer(5, twins, v.map)?.exact === false && findPointer(5, twins, v.map).pointer === `${F}#L1-L3`);
ok('notes: a private one carries no words', JSON.stringify((view(), await (async () => { answers = { ...good, archive: { schema: S, entries: [E(1, 'user', null), E(4, 'assistant', '[tool_use: Bash]', 7)] } }; const n = await view().notes(); answers = good; return n; })())) === JSON.stringify([{ private: true, tokens: 9 }, { role: 'assistant', gist: '[tool_use: Bash]', fetch: E(4).fetch }]));
ok('mid-turn messages come from the session file, by the right speaker', (await v.midTurn())[0].events[0].from.id === 'Lupo');

// --- every way of not knowing: a named state, and never "in"
const not = async (name, want, o, prep = () => {}, undo = () => { answers = good; hang = false; }) => {
  prep(); const r = await view(o).now(); undo();
  const drawn = rows.map(x => ctxState({ type: 'text', source_uuid: x.uuid }, lines[x.uuid], r));
  ok(`${name}: ${want}, with a reason, and nothing drawn as "in"`, r.state === want && r.why && !drawn.includes('in') && drawn.every(d => d === 'unknown'), [r, drawn[0]]);
};
await not('no Observatory set up', 'not-set-up', { observatory: () => null });
await not('Observatory not running', 'no-answer', { observatory: () => 'http://127.0.0.1:9' });
await not('Observatory drops the connection', 'no-answer', {}, () => { hang = true; });
await not('Observatory too old for /window', 'no-answer', {}, () => { answers = { archive: good.archive }; });
await not('another schema', 'other-version', {}, () => { answers = { ...good, window: { ...good.window, schema: 'ferry-observatory.v9' } }; });
await not('it cannot read the session', 'no-answer', {}, () => { answers = { ...good, window: { ...good.window, source: { state: 'unreadable' } } }; });
await not('it gives no cut', 'no-answer', {}, () => { answers = { ...good, window: { ...good.window, start_after_seq: null } }; });
await not('it watches ANOTHER session', 'other-session', {}, () => { answers = { ...good, window: { ...good.window, layers: [{ seq: 10, ts: sec(10) + 5 }] } }; });
await not('it shows no records to compare', 'other-session', {}, () => { answers = { ...good, window: { ...good.window, layers: [] } }; });
await not('our session file is gone', 'error', { transcript: () => path.join(dir, 'gone.jsonl') });
ok('no answer yet: unknown', ctxState({ type: 'text', source_uuid: 'x' }, 5, null) === 'unknown');

// --- a slow Observatory: "reading", then the answer, without being asked twice
{ let gate, asked = 0; const slowFetch = async (...x) => { asked++; await new Promise(r => { gate = r; }); return fetch(...x); };
  const s = view({ waitMs: 30, maxAgeMs: 0, fetchImpl: slowFetch });
  const one = await s.now(), two = await s.now();
  ok('slow: says it is reading, draws nothing as "in"', one.state === 'reading' && one.why && ctxState({ type: 'text', source_uuid: 'u10' }, 10, one) === 'unknown', one);
  ok('slow: a second viewer does not start a second reading', two.state === 'reading' && asked === 1, asked);
  s.fetchImpl = fetch; gate(); await s.asking;
  s.maxAgeMs = 60000; ok('slow: the reading goes on and its answer is kept', (await s.now()).state === 'ok');
  s.maxAgeMs = 0; s.fetchImpl = slowFetch; ok('slow later: the last good answer, with its own time', (await s.now()).start_line === 9);
  s.last.asked -= 121000; ok('…but not an old one', (await s.now()).state === 'reading'); s.fetchImpl = fetch; gate(); await s.asking; }

// --- Ferry's boundary (2026-12-31): a compact_boundary that takes nothing out of the context
{ const f4 = path.join(dir, 'd.jsonl'), put = { type: 'system', subtype: 'compact_boundary', uuid: 'pb', timestamp: T(20), compactMetadata: { ferry: true } };
  const sum = { type: 'user', uuid: 'ps', timestamp: T(20), isCompactSummary: true, message: { role: 'user', content: '[ROLLING_CONTEXT_SUMMARY]\nnotes' } };
  const more = [{ ...rows[6], uuid: 'u21', timestamp: T(21) }, { ...rows[7], uuid: 'u22', timestamp: T(22) }, u(23, 'after it')];
  fs.writeFileSync(f4, [...rows, put, sum, ...more].map(r => JSON.stringify(r)).join('\n') + '\n');
  const before = view({ transcript: () => f4 }), r1 = await before.now();
  ok('boundary: the cut and the earlier compaction stay where they were', r1.start_line === 9 && r1.compaction_line === 3, r1);
  ok('boundary: the notes it puts in are not counted as a message', r1.messages.all === 10, r1.messages);
  answers = { ...good, window: { ...good.window, start_after_seq: 16, cut_from: 'own-chain', layers: [{ seq: 17, ts: sec(23) }] } };
  const r2 = await view({ transcript: () => f4 }).now(); answers = good;
  ok('boundary: after the next curation, what Ferry moved out is still "moved out"', ctxState({ type: 'text', source_uuid: 'u5' }, 5, r2) === 'moved' && ctxState({ type: 'text', source_uuid: 'u1' }, 1, r2) === 'compacted', r2);
  ok('boundary: its line does not say "compaction"', /put away/.test(ctxLines(rowsOf0([12, 17]), r1, 'K', () => 'then').map(x => x[2]).join()) && !/compaction/.test(ctxLines(rowsOf0([12, 17]), r1, 'K', () => 'then').map(x => x[2]).join())); }

// --- the page's rules
ok('a helper\'s own words were never the mind\'s', ctxState({ type: 'text', source_uuid: 'x', agent_id: 'a' }, null, c) === 'never');
ok('thinking, files and dividers are not messages', [{ type: 'thinking', source_uuid: 'x' }, { type: 'file', source_uuid: 'x' }, { type: 'subagent_start' }].every(e => ctxState(e, 99, c) === null));
ok('pinned beats moved out', ctxState({ type: 'text', source_uuid: 'x' }, 5, { ...c, pinned: [5] }) === 'pinned');
const ring = { type: 'user_message', source_uuid: 'x', body: { text: 'Another Claude session sent a message:\n<cross-session-message from="a">\n[doorbell] hacs: 1' } };
ok('a ring, while tag rules run, is not vouched for', ctxState(ring, 10, { ...c, rules_active: true }) === 'unknown' && ctxState(ring, 10, c) === 'in');
ok('nor does talking ABOUT a ring count as one', ctxState({ type: 'text', source_uuid: 'x', body: { text: 'the [doorbell] rang' } }, 10, { ...c, rules_active: true }) === 'in');
const rowsOf = ns => ns.map(n => ({ line: n, ms: n ? Date.parse(T(n)) : null }));
const L = (ns, cc = c) => ctxLines(rowsOf(ns), cc, 'Kestrel', () => 'then').map(([i, k]) => `${i}${k}`).join();
ok('dated lines: compaction, cut, and the moment Ferry ran', L([1, 2, 4, 5, 9, 10, 11, 12]) === '2was,5cut', L([1, 2, 4, 5, 9, 10, 11, 12]));
ok('no cut line when none of what is above is loaded', !L([10, 11, 12]).includes('cut'));
ok('no lines at all without an answer', L([1, 10], { state: 'no-answer' }) === '');

// --- the line counter against awkward files
const m = new LineMap(); const f2 = path.join(dir, 'b.jsonl');
fs.writeFileSync(f2, '{"uuid":"a"}\nnot json\n\n{"uuid":"b"}\n{"uuid":"c"');            // junk, a blank line, a half-written last line
await m.update(f2); ok('junk and blank lines are counted, a half line is not', m.line.get('b') === 4 && m.n === 4, [...m.line]);
fs.appendFileSync(f2, '}\n{"uuid":"a"}\n'); await m.update(f2);
ok('it continues where it stopped; the last place of a repeated id wins', m.line.get('c') === 5 && m.line.get('a') === 6);
fs.writeFileSync(f2, '{"uuid":"z"}\n'); await m.update(f2); ok('a replaced file is read afresh', m.line.get('z') === 1 && !m.line.has('a'));
ok('one record at the wrong time is enough to refuse', !sameTranscript([{ seq: 4, ts: sec(4) }, { seq: 5, ts: sec(5) + 60 }], v.map));
const edge = (es, at = 8) => JSON.stringify(edgeLine(at, es, v.map));
ok('edge: a matching note moves it', edge(entries) === '{"edge":9,"unsure":9}', edge(entries));
ok('edge: a private note, no words, is matched by order and speaker', edge([...entries.slice(0, 6), E(7, 'assistant', null)]) === '{"edge":9,"unsure":9}');
// --- a helper's notes (Hark's case): not ours, never shown, and doubt up to the next tool call
{ const theirs = [E(1, 'user', 'do this for me'), E(2, 'assistant', '[tool_use: Read]'), E(3, 'user', '[tool_result] theirs')];
  ok('a helper\'s notes are recognised', !ownNotes(theirs) && ownNotes(entries));
  ok('so are those of a helper forked from this conversation', !ownNotes([...entries, ...theirs]));
  answers = { ...good, archive: { schema: S, entries: theirs }, series: { curations: [
    { t: sec(2), turns: 1, trigger_ctx: 9, curated_request: { ctx: 3 }, curated_request_basis: 'no stream label: note + side-call rule', last_main_before_curated: { ctx: 1 } },
    { t: sec(12), turns: 7, trigger_ctx: 5, curated_request: { ctx: 3 }, curated_request_basis: 'stream column: main', last_main_before_curated: { ctx: 5 }, latest_main: { ctx: 4 } },
    { t: sec(12), turns: 9, trigger_ctx: 6, curated_request: { ctx: 3 }, curated_request_basis: 'stream column: main', last_main_before_curated: { ctx: 5 } },
    { t: sec(12), turns: 8, trigger_ctx: 5, curated_request: null, curated_request_basis: 'stream column: main', last_main_before_curated: null }] } };
  const h = view(), r = await h.now(), n = await h.notes(), p = await h.pointer('u5'); answers = good;
  ok('…and never shown or offered as the mind\'s', r.state === 'ok' && r.notes === null && n === null && p === null, [r, n, p]);
  ok('…the messages at the cut are in doubt, not "in"', r.start_line === 8 && r.unsure_line === 12 && r.messages.in_context === 0, r);
  ok('…and a helper\'s curation draws no line', r.curations.map(x => x.turns).join() === '1,7', r.curations); }
{ const f3 = path.join(dir, 'c.jsonl'); fs.writeFileSync(f3, [...rows, { ...rows[6], uuid: 'u13' }, a(14, text('after another tool call'))].map(r => JSON.stringify(r)).join('\n') + '\n');
  const m3 = new LineMap(); await m3.update(f3); ok('doubt ends at the next tool call', JSON.stringify(edgeLine(8, [E(1, 'user', '[tool_result] theirs')], m3)) === '{"edge":8,"unsure":12}', edgeLine(8, [E(1, 'user', '[tool_result] theirs')], m3)); }
{ answers = { ...good, window: { ...good.window, start_after_seq: 9, cut_from: 'own-chain' }, series: { curations: [{ t: sec(12), turns: 7, owner: 'own', status: 'landed' }, { t: sec(12), turns: 8, owner: 'own', status: 'never_landed' }, { t: sec(12), turns: 9, owner: 'helper', status: 'landed' }] } };
  const r = await view().now(); answers = good;
  ok('an exact cut (0.8.1) is taken as it is, with no doubt after it', r.start_line === 9 && r.unsure_line === 9 && r.messages.in_context === 3, r);
  ok('…and its own word on whose curation landed', r.curations.map(x => x.turns).join() === '7', r.curations); }
ok('edge: words that do not match leave the message in doubt', edge([...entries.slice(0, 6), E(7, 'assistant', 'something else')]) === '{"edge":8,"unsure":9}');
ok('edge: so does another speaker', edge([...entries.slice(0, 6), E(7, 'user', 'It is done')]) === '{"edge":8,"unsure":9}');
ok('edge: notes after a tool record that is not at the cut are in doubt too', edge([...entries.slice(0, 4), E(7, 'assistant', 'It is done')]) === '{"edge":8,"unsure":9}');
ok('edge: notes from before a compaction cast no doubt on what follows it', edge([E(1, 'user', 'x', 2), E(2, 'assistant', 'y')], 3) === '{"edge":3,"unsure":3}');
ok('edge: no notes after the last tool record, nothing in doubt', edge(entries.slice(0, 5)) === '{"edge":8,"unsure":8}');
{ const cc = { ...c, start_line: 8, unsure_line: 9 }; ok('a message in doubt is "can\'t tell", never "in"', ctxState({ type: 'text', source_uuid: 'x' }, 9, cc) === 'unknown' && ctxState({ type: 'text', source_uuid: 'x' }, 10, cc) === 'in'); }

srv.close(); fs.rmSync(dir, { recursive: true });
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
