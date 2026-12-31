/**
 * What does this mind have in front of it? (docs/SHIP-CARD-context-view.md)
 *
 * The mirror has NO OPINION of its own about this. Zara's Context Observatory
 * works out where Ferry's cut is; this module asks it, joins the answer to our
 * events by transcript line, and says plainly when it could not.
 *
 * Three things it does add, each because the card demands it:
 *   - It PROVES the Observatory is looking at the same transcript (sampled record
 *     times must match line for line). A right-looking answer about another
 *     session would be worse than none.
 *   - It fixes the last few messages at the cut. The Observatory finds the cut by
 *     tool ids, so plain-text messages archived just after the last tool call look
 *     as if they were still there. Ferry's notes begin with the message's own
 *     words, so those can be recognised.
 *   - It never guesses: every way of not knowing has its own name.
 *
 * Costs the mind nothing: reads files and one local HTTP service.
 */
import fs from 'node:fs';
import { normalizeEntry, midTurnEntry } from './normalizer.mjs';

const SCHEMA = 'ferry-observatory.v3';
const tick = () => new Promise(r => setImmediate(r));
const squash = s => String(s ?? '').replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').split(/\s+/).join(' ').trim();

/** Transcript line numbers, built incrementally: uuid -> line, and per line its time and first words. */
export class LineMap {
  /** @param {object} who  the normalizer's ctx, so events are attributed as everywhere else */
  constructor(who = { instance: 'm' }) { this.who = who; this.reset(); }
  reset() {
    this.path = null; this.offset = 0; this.n = 0; this.rest = Buffer.alloc(0); this.ino = null;
    this.line = new Map();        // uuid -> last line it appears on (a compaction re-writes a few)
    this.time = [null];           // [line] -> ms
    this.words = new Map();       // line -> { role, text } for messages with text
    this.talk = [];               // lines holding a message the page shows
    this.compactions = [];        // { line, ts, put_away }: put_away = Ferry's boundary, which takes nothing out of the context
    this.tools = [];              // lines holding a tool call or its result
    this.midTurn = [];            // { line, events } for messages that arrived while the mind was working
  }
  async update(path) {
    if (this.busy) return this.busy;
    this.busy = this.#read(path).finally(() => { this.busy = null; });
    return this.busy;
  }
  async #read(path) {
    const st = fs.statSync(path);
    if (path !== this.path || st.ino !== this.ino || st.size < this.offset) { this.reset(); this.path = path; this.ino = st.ino; }
    const fd = fs.openSync(path, 'r');
    try {
      const buf = Buffer.alloc(2 << 20);
      while (this.offset < st.size) {
        const got = fs.readSync(fd, buf, 0, buf.length, this.offset);
        if (!got) break;
        this.offset += got;
        let chunk = Buffer.concat([this.rest, buf.subarray(0, got)]), nl;
        let from = 0;
        while ((nl = chunk.indexOf(10, from)) >= 0) { this.#take(chunk.toString('utf8', from, nl)); from = nl + 1; }
        this.rest = Buffer.from(chunk.subarray(from));
        await tick();                       // a 100 MB transcript must not freeze the page's stream
      }
    } finally { fs.closeSync(fd); }
  }
  #take(raw) {
    const n = ++this.n;
    let e = null;
    try { e = JSON.parse(raw); } catch { /* counted as a line all the same */ }
    this.time[n] = e?.timestamp ? Date.parse(e.timestamp) : null;
    if (!e) return;
    if (e.uuid) this.line.set(e.uuid, n);
    if (e.type === 'system' && e.subtype === 'compact_boundary') this.compactions.push({ line: n, ts: e.timestamp || null, put_away: e.compactMetadata?.ferry === true });
    const c = e.message?.content;
    if (Array.isArray(c) && c.some(b => b?.type === 'tool_use' || b?.type === 'tool_result')) this.tools.push(n);
    let evs = [];
    try { evs = normalizeEntry(e, this.who); } catch { /* the page shows nothing for it either */ }
    if (evs.length && midTurnEntry(e)) this.midTurn.push({ line: n, events: evs });
    const t = evs.find(x => x.type === 'text' || x.type === 'user_message');
    if (t) { this.talk.push(n); this.words.set(n, { role: e.type === 'assistant' ? 'assistant' : 'user', text: squash(t.body?.text).slice(0, 160) }); }
  }
}

/** Do the Observatory's records sit on the same lines, at the same times, as ours? */
export function sameTranscript(layers, map) {
  const have = (layers || []).filter(l => l.seq && l.ts);
  const step = Math.max(1, Math.floor(have.length / 12));
  let ok = 0, seen = 0;
  for (let i = 0; i < have.length; i += step) {
    const t = map.time[have[i].seq];
    seen++;
    if (t != null && Math.abs(t / 1000 - have[i].ts) < 1) ok++;
  }
  return seen >= 1 && ok === seen;
}

/**
 * Are these Ferry's notes about THIS conversation? The Observatory (up to 0.8.0)
 * serves the newest curation, and with helpers at work the newest is usually a
 * helper's (Hark, 2026-12-28: 304 notes on their page, none of them theirs). Ferry
 * copies tool ids, so the last note about a tool must have a line in our session.
 * The LAST one: a helper forked from this conversation shares its beginning.
 */
export function ownNotes(entries) {
  const tools = entries.filter(e => e.seq || /^\[tool_(use|result)/.test(e.gist || ''));
  return tools.length > 0 && !!tools[tools.length - 1].seq;
}

/**
 * Was this curation the mind's own, and has it reached the mind? A helper's starts at
 * the helper's size, not at that of the mind's last request before it. Curations from
 * before Ferry labelled its requests can't be told apart, and are kept.
 */
export function ownCuration(c) {
  if (c.owner) return c.owner === 'own' && c.status === 'landed';       // 0.8.1 and later say so themselves
  if (!/^stream column/.test(c.curated_request_basis || '')) return !('curated_request' in c) || !!c.curated_request;
  return !!c.curated_request && c.last_main_before_curated?.ctx === c.trigger_ctx;
}

/**
 * Where the window really begins: { edge, unsure }. The Observatory's cut, moved past
 * plain-text messages Ferry archived after it. Lines in (edge, unsure] are ones the
 * archive also seems to hold but whose words did not match: nobody can vouch for
 * them, so they must not be drawn as "in context" (Hark, 2026-12-28: the page said
 * "has it" about a reply that was out).
 *
 * The archive keeps the session's order, so its last notes belong to the next
 * messages one by one. A note without words (private) is matched by that alone.
 *
 * Doubt has an end: the cut is the newest tool record in the archive, so the next
 * tool record is NOT in it, and neither is anything after that one. Without notes of
 * our own to go by, everything up to there is in doubt.
 */
export function edgeLine(start, entries, map) {
  const next = map.tools.find(n => n > start) ?? Infinity;
  const until = map.talk.filter(n => n > start && n < next).pop() ?? start;
  if (entries.length && !ownNotes(entries)) return { edge: start, unsure: until };
  const r = matchEdge(start, entries, map);
  return { edge: r.edge, unsure: Math.max(r.edge, Math.min(r.unsure, until)) };
}
function matchEdge(start, entries, map) {
  const last = entries.map(e => !!e.seq).lastIndexOf(true);
  const none = { edge: start, unsure: start };
  if (last < 0) return none;
  // Notes from before the last compaction say nothing about what came after it.
  if (entries[last].seq <= Math.max(0, ...map.compactions.filter(c => c.line <= start && !c.put_away).map(c => c.line))) return none;
  const tail = entries.slice(last + 1).filter(e => e.role === 'user' || e.role === 'assistant');   // reminders are not messages here
  const after = map.talk.filter(n => n > start);
  // The last tool record we can place is not where the cut is: these notes may belong elsewhere. Say so.
  if (entries[last].seq !== start) return { edge: start, unsure: after[tail.length - 1] ?? start };
  let edge = start;
  for (let k = 0; k < tail.length; k++) {
    const w = map.words.get(after[k]), g = tail[k].gist;
    if (!w) break;
    if (w.role !== tail[k].role || (g != null && !w.text.startsWith(squash(g)))) return { edge, unsure: after[tail.length - 1] ?? after[after.length - 1] };
    edge = after[k];
  }
  return { edge, unsure: edge };
}

/** Where in Ferry's archive one message is: exact, a short range, or null. */
export function findPointer(line, entries, map) {
  const at = entries.filter(e => e.seq === line)[0];
  if (at) return { exact: true, pointer: at.pointer, fetch: at.fetch };
  let lo = -1, hi = entries.length;
  entries.forEach((e, i) => { if (e.seq && e.seq < line) lo = i; if (e.seq && e.seq > line && i < hi) hi = i; });
  const w = map.words.get(line);
  const near = entries.slice(Math.max(0, lo), hi + 1);
  if (w?.text) {
    const hit = near.filter(e => e.gist && e.role === w.role && w.text.startsWith(squash(e.gist)));
    if (hit.length === 1) return { exact: true, pointer: hit[0].pointer, fetch: hit[0].fetch };
  }
  const a = near[0], b = near[near.length - 1];
  if (lo >= 0 && hi < entries.length && a.file === b.file && b.line - a.line <= 12)
    return { exact: false, pointer: `${a.file}#L${a.line}-L${b.line}`, fetch: a.fetch.replace(/'[^']*'$/, `'${a.file}#L${a.line}-L${b.line}'`) };
  return null;
}

export class ContextView {
  /**
   * @param {object} o  transcript(): path · observatory(): url or null · log
   *                    · maxAgeMs: how old an answer may be before it is asked again
   */
  constructor({ transcript, observatory, who, log = () => {}, maxAgeMs = 10000, waitMs = 2500, fetchImpl = fetch }) {
    Object.assign(this, { transcript, observatory, log, maxAgeMs, waitMs, fetchImpl });
    this.map = new LineMap(who); this.last = null; this.entries = [];
  }

  async #get(base, p) {
    const r = await this.fetchImpl(`${base}/api/v1/${p}`, { signal: AbortSignal.timeout(90000) });
    if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { http: r.status });
    return r.json();
  }

  /**
   * The answer for the page, soon. Never throws.
   *
   * A first reading of a long session can take the Observatory half a minute
   * (Hark, 50 MB, 2026-12-28), and "can't tell" is the wrong thing to say about
   * that: it will be able to, shortly. So after waitMs the page gets the previous
   * good answer if it is under two minutes old (it carries its own time), else
   * "reading", and asks again. The reading itself goes on.
   */
  async now() {
    if (this.last && Date.now() - this.last.asked < this.maxAgeMs) return this.last.answer;
    const slow = new Promise(r => setTimeout(r, this.waitMs, null).unref?.());
    const answer = await Promise.race([this.#fresh(), slow]);
    if (answer) return answer;
    if (this.last?.answer.state === 'ok' && Date.now() - this.last.asked < 120000) return this.last.answer;
    return { state: 'reading', why: 'the Observatory is still reading a long session' };
  }

  #fresh() {
    if (this.asking) return this.asking;
    this.asking = this.#ask().catch(err => ({ state: 'error', why: `the mirror could not work it out (${err.message})` }))
      .then(answer => { this.last = { asked: Date.now(), answer }; if (answer.state !== this.said) { this.said = answer.state; this.log(`context view: ${answer.state}${answer.why ? ' — ' + answer.why : ''}`); } return answer; })
      .finally(() => { this.asking = null; });
    return this.asking;
  }

  async #ask() {
    const base = this.observatory();
    if (!base) return { state: 'not-set-up', why: 'this mirror has not been told where the mind’s Observatory is' };
    let w, a;
    try { w = await this.#get(base, 'window'); a = await this.#get(base, 'archive'); }
    catch (err) { return { state: 'no-answer', why: `the Observatory did not answer (${err.http ? err.message : err.cause?.code || err.name})` }; }
    if (w.schema !== SCHEMA || a.schema !== SCHEMA)
      return { state: 'other-version', why: `the Observatory speaks ${w.schema || 'something else'}, this mirror understands ${SCHEMA}` };
    if (w.source?.state !== 'ok') return { state: 'no-answer', why: `the Observatory cannot read the session (${w.source?.state || 'unknown'})` };
    if (typeof w.start_after_seq !== 'number') return { state: 'no-answer', why: 'the Observatory does not say where the window starts' };

    await this.map.update(this.transcript());
    if (!sameTranscript(w.layers, this.map))
      return { state: 'other-session', why: 'the Observatory is looking at a different session than this mirror' };

    // From 0.8.1 the Observatory knows whose curation is whose and gives the exact cut
    // ("own-chain"). Then there is nothing for us to work out, and nothing to doubt.
    const exact = w.cut_from === 'own-chain';
    const all = Array.isArray(a.entries) ? a.entries : [], own = exact || ownNotes(all);
    this.entries = own ? all : [];               // never a helper's words under the mind's name
    const { edge: start, unsure } = exact ? { edge: w.start_after_seq, unsure: w.start_after_seq } : edgeLine(w.start_after_seq, all, this.map);
    const compacted = this.map.compactions.filter(c => c.line <= w.start_after_seq && !c.put_away);
    let pinned = [], rules = false;
    try {
      const t = await this.#get(base, 'tags');
      const v = t.tags_view || {};
      rules = /^active/.test(v.state || t.ferry?.tags_state || '');
      pinned = [...(v.pins || [])].filter(p => p.private === false && p.seq && p.state === 'riding').map(p => p.seq);
    } catch { /* an Observatory without /tags: no pins to show */ }
    let curations = [];
    try { curations = ((await this.#get(base, 'series')).curations || [])
      .filter(ownCuration).map(c => ({ t: c.t, turns: c.turns ?? null })); } catch { /* dates only */ }

    return {
      state: 'ok', as_of: w.generated_at, start_line: start, unsure_line: unsure,
      compaction_line: compacted.length ? compacted[compacted.length - 1].line : 0,
      compactions: this.map.compactions, curations, pinned, rules_active: rules,
      messages: { all: this.map.talk.length, in_context: this.map.talk.filter(n => n > unsure).length },
      notes: own || !all.length ? this.entries.length : null,     // null: there are notes, but not this mind's
    };
  }

  /** uuid -> transcript line, for the events a page is showing. */
  async lines(uuids) {
    await this.map.update(this.transcript());
    return Object.fromEntries(uuids.map(u => [u, this.map.line.get(u) ?? null]));
  }

  /**
   * Messages that arrived mid-turn, straight from the session file. A mirror older
   * than 2026-12-27 did not record them, so the page fills its gaps from here.
   * The last minute is left out: those are on their way through the live stream.
   */
  async midTurn() {
    await this.map.update(this.transcript());
    const old = Date.now() - 60000;
    return this.map.midTurn.filter(m => Date.parse(m.events[0].ts) < old).map(m => ({ line: m.line, events: m.events }));
  }

  async pointer(uuid) {
    const now = await this.now();
    const line = this.map.line.get(uuid);
    if (now.state !== 'ok' || !line || line > now.start_line) return null;
    return findPointer(line, this.entries, this.map);
  }

  /** Ferry's one-line notes, as the mind has them. Private ones carry a size and nothing else. */
  async notes() {
    const now = await this.now();
    if (now.state !== 'ok' || now.notes === null) return null;
    return this.entries.map(e => e.private || e.gist == null
      ? { private: true, tokens: e.tokens_estimate ?? null }
      : { role: e.role, gist: e.gist, fetch: e.fetch });
  }
}
