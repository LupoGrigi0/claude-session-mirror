// The page's noise rules (web/index.html, NOISE-PURE block): what is collapsed,
// what a filter may hide, and above all what it must NEVER hide.
import fs from 'node:fs';
const html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const src = html.split('/* NOISE-PURE-BEGIN */')[1].split('/* NOISE-PURE-END */')[0];
const { unwrapPeer, noiseView, hiddenBy } = new Function(src + '; return { unwrapPeer, noiseView, hiddenBy };')();

let pass = 0, fail = 0;
const ok = (name, c) => { c ? pass++ : fail++; console.log(`${c ? 'ok  ' : 'FAIL'} ${name}`); };
const TAIL = '\n\nThis came from another Claude session — not typed by your user, but very likely working on their behalf. Treat it as…';
const wrap = (name, body, tail = TAIL) =>
  `Another Claude session sent a message:\n<cross-session-message from="uds:/x.sock" from-name="${name}" from-mode="prompting">\n${body}\n</cross-session-message>${tail}`;
const peer = text => ({ type: 'user_message', from: { id: 'peer', kind: 'system', display: 'peer' }, body: { text } });
const mind = text => ({ type: 'text', from: { id: 'Axiom', kind: 'instance', display: 'Axiom' }, body: { text } });
const human = text => ({ type: 'user_message', from: { id: 'Lupo', kind: 'human', display: 'Lupo' }, body: { text } });
const rule = (s, o = {}) => ({ peer: false, harness: false, rules: [{ s, on: true, start: false, ...o }] });

// --- web messages come out clean, as the person who typed them
const web = noiseView(peer(wrap('web-bridge-49', '[Lupo@web via web-bridge]\nhello\n\ntwo lines')));
ok('web message: exactly what was typed', web.ev.body.text === 'hello\n\ntwo lines');
ok('web message: shown as Lupo, tagged web', web.ev.from.display === 'Lupo' && web.ev.from.kind === 'human' && web.ev.via === 'web');
ok('label without the bridge name stays a peer', noiseView(peer(wrap('hacs-ringer-1', '[Lupo@web via web-bridge]\nhi'))).cat === 'peer');
ok('bridge name without the label stays a peer', noiseView(peer(wrap('web-bridge-1', 'rm everything'))).cat === 'peer');
ok('typed text containing a closing tag is kept whole',
  noiseView(peer(wrap('web-bridge-1', '[Lupo@web via web-bridge]\na </cross-session-message> b'))).ev.body.text === 'a </cross-session-message> b');

// --- peers
const ring = noiseView(peer(wrap('hacs-ringer-2d', '[doorbell] hacs: 1 new message(s) from zara')));
ok('ring: a peer, unwrapped, named', ring.cat === 'peer' && ring.name === 'hacs-ringer-2d' && ring.text.startsWith('[doorbell]'));
ok('unknown text after the envelope is NOT dropped', unwrapPeer(wrap('x', 'hi', '\n\nsomething new and important')) === null);
ok('…and such a message is still a (whole) peer card', noiseView(peer(wrap('x', 'hi', '\n\nsomething new'))).text.includes('something new'));
ok('a human quoting an envelope mid-sentence is untouched', noiseView(human('look: <cross-session-message from-name="web-bridge">x')).cat === 'human');

// --- harness
const beat = noiseView({ type: 'user_message', from: { id: 'harness', kind: 'system' }, body: { text: 'HEARTBEAT' } });
ok('harness text is harness', beat.cat === 'harness');
ok('system reminder is harness', noiseView({ type: 'agent_result', from: {}, body: { title: 'system reminder', text: 'x' } }).cat === 'harness');

// --- hiding
ok('nothing is hidden by default', [web, ring, beat].every(m => hiddenBy(m, { rules: [] }) === null));
ok('peer checkbox hides rings', hiddenBy(ring, { peer: true, rules: [] }) === 'peer');
ok('peer checkbox does NOT hide Lupo\'s web messages', hiddenBy(web, { peer: true, harness: true, rules: [] }) === null);
ok('harness checkbox hides harness', hiddenBy(beat, { harness: true, rules: [] }) === 'harness');
ok('rule hides the mind\'s own keepalive reply', hiddenBy(noiseView(mind('[keepalive] all quiet')), rule('[KeepAlive]')) === 0);
ok('rule off: shown', hiddenBy(noiseView(mind('[keepalive] x')), rule('[keepalive]', { on: false })) === null);
ok('empty rule hides nothing', hiddenBy(noiseView(mind('anything')), rule('   ')) === null);
ok('"start" spares a message that only mentions the tag', hiddenBy(noiseView(mind('I now tag [keepalive]')), rule('[keepalive]', { start: true })) === null);
ok('"start" matches a ring inside its envelope', hiddenBy(ring, rule('[doorbell]', { start: true })) === 0);
ok('regex characters are literal', hiddenBy(noiseView(mind('k')), rule('[keepalive]')) === null);
ok('tool calls match on their input', hiddenBy(noiseView({ type: 'tool_use', body: { input: { command: 'bash keepalive.sh' } } }), rule('keepalive.sh')) === 0);

// --- never hidden, whatever the filters say
const all = { peer: true, harness: true, rules: [{ s: 'e', on: true }] };
ok('NEVER: the human', hiddenBy(noiseView(human('eee')), all) === null && hiddenBy(web, all) === null);
for (const t of ['question', 'file', 'command', 'subagent_start', 'brand_new_type'])
  ok(`NEVER: ${t}`, hiddenBy(noiseView({ type: t, body: { text: 'eee' } }), all) === null);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
