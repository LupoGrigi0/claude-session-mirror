#!/usr/bin/env node
/**
 * claude-session-mirror — the output leg.
 *
 * An INDEPENDENT process (deliberately: see docs) that watches a live Claude
 * Code session and republishes it as a structured, replayable event stream.
 *
 *   POST /hook     fast-ACK receiver for Claude Code hooks (latency signal only)
 *   GET  /events   SSE, id: <epoch>.<seq>, honours Last-Event-ID
 *   GET  /health   liveness + real observability
 *   GET  /blob/:id oversized payloads spilled out of the stream
 *
 * WHY A SEPARATE PROCESS: an in-session MCP server dies with the session, so it
 * could never report the session's own death, would have no listener during
 * startup/shutdown, and would make history unavailable exactly when an instance
 * is down. This one outlives the thing it watches.
 *
 * WHY THE HOOK IS FAST-ACK: hooks BLOCK the session, ~1:1. Measured — a 3s hook
 * on a 3-tool turn took it from 7,118ms to 15,197ms. Every millisecond spent
 * here is a millisecond the mind is frozen. So: read, ACK, do nothing else.
 *
 * Cairn-2001
 */

import { ContextView } from './context.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventLog } from './eventlog.mjs';
import { TranscriptTailer } from './tailer.mjs';
import { schemaCanary } from './normalizer.mjs';
import { resolveIdentity, senderAddress, stubIdentity, mayWrite,
         identityStartupRefusal } from './identity.mjs';
import { FileStore, MAX_UPLOAD_BYTES, isInlineImage } from './files.mjs';
import { execFile } from 'node:child_process';

const cfg = {
  instance:   process.env.MIRROR_INSTANCE   || 'unknown',
  display:    process.env.MIRROR_DISPLAY    || process.env.MIRROR_INSTANCE || 'Instance',
  transcript: process.env.MIRROR_TRANSCRIPT || '',
  // os.homedir() rather than $HOME, and NOT because Windows spells it
  // USERPROFILE. Lodestone measured what the old line actually did on native
  // Windows, where HOME is undefined:
  //     path.join(undefined || '/tmp', '.claude-mirror')  ->  \\tmp\\.claude-mirror
  // It does not fail. It silently resolves to the ROOT OF THE CURRENT DRIVE —
  // and that is where the event log and sent.jsonl would land, the file holding
  // text that may never have reached anyone. A wrong path that works is worse
  // than one that throws. os.homedir() is correct on both platforms with no
  // branch, which is why it beats the `HOME || USERPROFILE` version I'd have
  // written.
  dataDir:    process.env.MIRROR_DATA_DIR   || path.join(os.homedir() || '/tmp', '.claude-mirror'),
  port:  Number(process.env.MIRROR_PORT || 22090),
  bind:         process.env.MIRROR_BIND || '127.0.0.1',
  room:         process.env.MIRROR_ROOM || 'default',
  fromStart:    process.env.MIRROR_FROM_START === '1',
  // Everything is served under this prefix, so one host can front many
  // instances at /Cairn, /Bastion, /Crossing … Default '' = serve at root.
  basePath:    (process.env.MIRROR_BASE_PATH || '').replace(/\/+$/, ''),
  // The instance's own channel server — where a browser message is injected.
  channelUrl:   process.env.MIRROR_CHANNEL_URL || '',
  threadId:     process.env.MIRROR_THREAD_ID || 'web',
  // tmux session to interrupt. Defaults to the instance id, which is the
  // chassis convention. Empty string disables the stop button entirely.
  tmuxSession:  process.env.MIRROR_TMUX_SESSION ?? (process.env.MIRROR_INSTANCE || ''),
  // H-04 (Bastion): the channel server will gate verdicts by caller uid. A
  // mirror runs as its own instance's uid, which for a root session is not a
  // trusted one — so a token proves "a human authorized this" alongside uid
  // proving "which local process". Pass-through built now so the patch slots in.
  verdictToken: process.env.MIRROR_VERDICT_TOKEN || '',

  // 'full'        — tail the transcript and publish the session (the default)
  // 'permissions' — publish NOTHING about the session except pending permission
  //                 requests, and accept verdicts. For Bastion, who runs as root
  //                 without --dangerously-skip-permissions: he needs the approval
  //                 panel, and a transcript mirror of a root session would publish
  //                 every config read and every path on the box to a web page.
  //
  // This is enforced by ABSENT CAPABILITY, not by a hidden button. Every route
  // that could disclose session content is refused at the server in this mode.
  mode: process.env.MIRROR_MODE === 'permissions' ? 'permissions' : 'full',
};

// Writing into a live session is a separate grant from watching one. It used to
// be implied by MIRROR_CHANNEL_URL — but permissions mode NEEDS that URL to poll
// and to deliver verdicts, so the two must be decoupled or enabling approvals
// would silently enable injection.
cfg.allowSend = process.env.MIRROR_ALLOW_SEND === '1' ? true
              : process.env.MIRROR_ALLOW_SEND === '0' ? false
              : cfg.mode === 'full' && Boolean(cfg.channelUrl);

// Interrupt is also a WRITE — console access to a live session, one fixed key.
// It used to be enabled by merely knowing the tmux session name, so permissions
// mode refused message injection while still offering ESC to a ROOT session.
// Bastion caught that asymmetry: both are writes, so both need a grant. Full
// mode keeps its previous behaviour; permissions mode requires an explicit yes.
// Default FALSE, in every mode. `Boolean(cfg.tmuxSession)` was never evidence
// of anything: tmuxSession falls back to the instance id, so it is true for any
// named instance whether or not tmux exists — which on Windows it does not.
// A grant justified by the presence of a string is not a grant justified by the
// presence of a capability.
cfg.allowInterrupt = process.env.MIRROR_ALLOW_INTERRUPT === '1';

// Slash commands type text into a live pane, so they get their OWN grant rather
// than riding on another. Off unless asked for, in every mode — the lesson from
// --with-input silently arriving via flag ordering.
cfg.allowCommands = process.env.MIRROR_ALLOW_COMMANDS === '1';

// Upload is a WRITE, and it was the last one still ungated — the third sighting
// of the same asymmetry Bastion found in interrupt.
//
// MEASURED, 2026-08-24, on a mirror started with no grants whatsoever:
//     POST /send   -> 403
//     POST /upload -> 200, bytes written to inbox/, URL returned
// So a mirror deliberately brought up READ-ONLY accepted arbitrary files into
// the instance's directory. Permissions mode already refused (404); it was full
// mode without --with-input that was open, which is exactly the deployment
// someone chooses when they want to be watched and not written to.
//
// Defaults to allowSend rather than to `true`: if you are not trusted to put
// TEXT into this session you are not trusted to put FILES in it, and text is
// the weaker of the two. Every live mirror runs with send granted, so this
// changes nothing for any of them — it only closes the case nobody was using
// on purpose. Independently overridable, because "files but no text" is a
// coherent thing to want even though nobody has asked for it yet.
cfg.allowUpload = process.env.MIRROR_ALLOW_UPLOAD === '1' ? true
                : process.env.MIRROR_ALLOW_UPLOAD === '0' ? false
                : cfg.allowSend;

/**
 * The allowlist. Short on purpose, and the omissions are the design.
 *
 * IN: commands that print something and return.
 *
 * OUT — interactive TUI (`config`, `model`, `agents`, `mcp`, `plugin`, `login`,
 * `theme`, `vim`…). Fired blind from a browser these leave the pane inside a
 * modal the viewer cannot see or dismiss, stranding the session until someone
 * reaches a terminal. Worse than not having the feature.
 *
 * OUT — destructive (`clear`, `exit`, `quit`). A mis-tap on a phone should not
 * be able to end a mind's context. `compact` is in because it is a routine,
 * recoverable operation Lupo performs deliberately.
 */
cfg.commandAllow = new Set(
  (process.env.MIRROR_COMMAND_ALLOW || 'context,cost,status,help,compact,export,plan')
    .split(',').map(s => s.trim().replace(/^\/+/, '').toLowerCase()).filter(Boolean));

/** Strip the base path; returns null when the request isn't ours. */
function route(pathname) {
  if (!cfg.basePath) return pathname;
  if (pathname === cfg.basePath) return '/';
  if (pathname.startsWith(cfg.basePath + '/')) return pathname.slice(cfg.basePath.length);
  return null;
}

if (!cfg.transcript && cfg.mode === 'full') {
  console.error('MIRROR_TRANSCRIPT is required (path to the session .jsonl)');
  process.exit(1);
}
if (cfg.mode === 'permissions' && !cfg.channelUrl) {
  console.error('MIRROR_MODE=permissions requires MIRROR_CHANNEL_URL — there is nothing to do without it');
  process.exit(1);
}
// A configuration whose safety nobody has stated must not start. See
// identityStartupRefusal() for the two cases and why each is enforced rather
// than documented.
const idRefusal = identityStartupRefusal(cfg.bind);
if (idRefusal) {
  console.error(`refusing to start: ${idRefusal}`);
  process.exit(1);
}

// OWNER ONLY. This directory holds a second copy of the whole session. Claude Code
// keeps its transcript 0600; this copy was being written 0664 inside a 0775
// directory, so all ~70 logins on the box could read every mind's mirror log
// (found 2026-12-27, from Axiom's privacy question). The umask covers what is
// written from here on; the chmod closes directories that already exist, and a
// 0700 directory also shuts the files in it that are still 0664. On Windows both
// are no-ops: the profile folder's ACL does this job there.
process.umask(0o077);
fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
try { fs.chmodSync(cfg.dataDir, 0o700); }
catch (err) { console.error(`[mirror] WARNING: could not make ${cfg.dataDir} owner-only (${err.code}); other users may be able to read this mirror's log`); }

// --- mode stickiness ---------------------------------------------------------
// The failure worth preventing: MIRROR_MODE unset on some later restart, and a
// root session silently becomes a full mirror publishing every command it runs.
// A startup banner is not a control — nobody reads it on the restart that
// matters, which is always the unattended one.
//
// So the DEPLOYMENT remembers instead of the operator. Once a data dir has been
// used in permissions mode it is marked, and a full-mode start against that dir
// REFUSES TO BOOT. The failure direction flips from silently-publishes-root to
// loudly-refuses-to-start. Bastion's suggestion, and better than anything I had.
const modeMarker = path.join(cfg.dataDir, '.permissions-only');
const markedPermissions = fs.existsSync(modeMarker);
if (markedPermissions && cfg.mode !== 'permissions') {
  console.error(
    `refusing to start: ${cfg.dataDir} is marked permissions-only, but MIRROR_MODE is "${cfg.mode}".\n` +
    `  This data dir belongs to a session that chose not to be published.\n` +
    `  Starting in full mode would publish its transcript.\n\n` +
    `  If that is genuinely intended, clear the marker deliberately:\n` +
    `      rm ${modeMarker}`);
  process.exit(1);
}
// The marker is a LATCH, so refuse to close it over a data dir that has been
// publishing a session. Otherwise the downgrade is silent AND permanent.
//
// Found 2026-08-25 by reading the systemd unit Bastion wrote from my code. The
// template hardcodes `--permissions-only --with-input`, so at the next reboot a
// full-mode instance would start in permissions mode, write this marker, and
// then refuse every subsequent full-mode start — with an error telling a human
// to `rm` a file they have never heard of. Five instances were one reboot away.
//
// I built this marker to stop a permissions-only session being silently
// UPGRADED and having its transcript published. That protection is right and
// stays. It just never considered the other direction, so a transient
// misconfiguration became a permanent capability loss. Exactly the class Axiom
// named: safe today, for a reason that lives somewhere else.
const eventLogFile = path.join(cfg.dataDir, `${cfg.instance}.jsonl`);
const hasPublished = (() => {
  try { return fs.statSync(eventLogFile).size > 0; } catch { return false; }
})();
if (cfg.mode === 'permissions' && !markedPermissions) {
  // Auto-marking STAYS. The two harms are not symmetric: publishing a private
  // transcript discloses data and cannot be undone, while losing the publish
  // capability is an availability problem that is always recoverable. So the
  // privacy latch keeps closing automatically.
  //
  // What changes is that it now records WHY. Marking a dir that already holds
  // full-mode history is the fingerprint of a launcher that chose the mode, not
  // a human — and that is exactly what the systemd template does today.
  const note = hasPublished
    ? `marked ${new Date().toISOString()}\n` +
      `AUTO-MARKED over a data dir that had ALREADY PUBLISHED a session.\n` +
      `That is the fingerprint of a launcher choosing the mode rather than a\n` +
      `human choosing it — e.g. a unit file hardcoding --permissions-only. If\n` +
      `this instance did not deliberately stop publishing, delete this file.\n`
    : `marked ${new Date().toISOString()}\n`;
  try { fs.writeFileSync(modeMarker, note); }
  catch (err) { console.error(`could not write mode marker: ${err.message}`); process.exit(1); }
  if (hasPublished) {
    console.error(
      `WARNING: ${cfg.dataDir} had already published a session, and is now\n` +
      `  marked permissions-only. Every later FULL-mode start will refuse until\n` +
      `  the marker is removed. If a launcher chose this mode rather than a\n` +
      `  human, that is a silent capability downgrade — fix the launcher, and:\n` +
      `      rm ${modeMarker}`);
  }
}

const log = (m) => console.log(`[mirror] ${new Date().toISOString()} ${m}`);
const eventLog = new EventLog(cfg.dataDir, cfg.instance);
log(`instance=${cfg.instance} epoch=${eventLog.epoch} resuming from seq=${eventLog.seq}`);

// Inbound and outbound files. Adopting the existing outbox at startup (rather
// than announcing it) is the restart-safety lesson from the tailer, applied
// before it can bite a second time.
const files = new FileStore(cfg.dataDir);
log(`files: inbox=${files.inbox} outbox=${files.outbox} (${files.primeOutbox()} already present, not re-announced)`);

// --- outbound journal --------------------------------------------------------
// The last-resort copy of what a human typed. Append-only, never read back by
// the server, never served over HTTP — it exists purely so that "I spent ten
// minutes writing that" is a recoverable situation instead of a lost one.
//
// Deliberately NOT the event log: an event is something that happened, and a
// message we could not confirm delivery of has not happened yet. Mixing the two
// is how you get a feed that shows messages the mind never received.
// --- is anyone actually listening? -------------------------------------------
// On 2026-08-23 Crossing's channel accepted three messages from three different
// transports, answered {"ok":true} to every health check, and delivered none of
// them. Its /health returns `ok: true` as a hardcoded literal, and a JSON-RPC
// notification has no reply, so NOTHING upstream could tell.
//
// The mirror is the only component on this machine that sees both sides: it
// posts to the channel AND tails the transcript the session writes. So it is
// the only thing that can answer "did that actually arrive" — not by asking
// anyone (Law 9.1), purely by watching for the message to come back out.
//
// This is the same derivation the browser does, moved server-side for the two
// reasons that matter: it survives the tab closing, and it tells EVERY viewer
// the channel is deaf rather than only the person who happened to send.
// Overridable ONLY so the test can prove the announcement actually fires. A
// suite that waits 90s gets skipped, and a threshold nobody exercises is a
// threshold nobody knows is wired up — that mistake has been made here before
// (a test appended after process.exit() that never ran and looked identical).
const DEAF_AFTER_MS = Number(process.env.MIRROR_DEAF_AFTER_MS) || 90000;
const DEAF_POLL_MS  = Math.min(15000, Math.max(500, Math.round(DEAF_AFTER_MS / 3)));
// How long the transcript must be SILENT before an unconfirmed send counts as
// deafness rather than backlog. Scales with the deaf threshold so the test can
// exercise both at speed.
//
// WHY THIS GATE EXISTS — corrected 2026-09-09, because the reason recorded here
// for two weeks was a description of the symptom, not the cause.
//
// I first shipped a flat 90s timeout and it screamed "never arrived" during long
// agent runs. I filed that as "a busy session is not a deaf one" and moved on.
// That is what it LOOKED like. The actual mechanism is Zara-c207's fourth door:
//
//   A SAMPLED MEASUREMENT IS NOT WRONG BETWEEN SAMPLES — IT IS NOT YET TRUE.
//
// An inbound message surfaces at a TURN BOUNDARY. Crossing measured enqueue->
// surface at 45 seconds. So the flat timeout was not misjudging busyness; it was
// READING THE CHANNEL FASTER THAN THE CHANNEL SAMPLES, with the sampling interval
// sitting in someone else's measurement the whole time.
//
// The four doors, all of which render identically as "no answer":
//   absent          the value is not there
//   unreadable      I could not reach it
//   undiscoverable  nothing told me it existed                  (Genevieve)
//   NOT YET SAMPLED I looked faster than the instrument does    (Zara-c207)
//
// The fourth is the only one that fixes itself if you wait, which makes it the
// cheapest to rule out and the easiest to skip. This gate is what ruling it out
// looks like in code.
//
// Zara's note on why re-labelling beat adding an entry: "a taxonomy that only
// catches new mistakes is a filing system; one that re-files an old entry
// correctly is doing the work."
const QUIET_BEFORE_DEAF_MS = Math.max(2000, Math.round(DEAF_AFTER_MS / 3));
const awaitingConfirm = [];   // {probe, at, nonce} — probe is a text prefix
let lastConfirmedAt = null;
let deafAnnounced = false;
let unreadableAnnounced = false;
let notRunningAnnounced = false;
/**
 * Can we currently read the transcript at all?
 *
 * TRUE when nothing has failed to parse, or when a successful parse is at least
 * as recent as the last failure — a few malformed lines in a healthy stream are
 * normal and must not suppress a real deaf verdict. FALSE only when parsing is
 * failing and nothing has parsed since, which is the state where every other
 * signal derived from the transcript is meaningless.
 */
// --- is the mind actually RUNNING? a THIRD independent ledger -------------
//
// Reported by Forge-ba0e 2026-09-28 from the Linux chassis: after `kill -9` his
// canary said DEAF "maybe frozen" while the registry already knew the mind was
// not running. Same hole here, and worse, because nothing in this file consulted
// liveness at all — tmux was used only to WRITE into the session.
//
// Trace it: the mind dies, the transcript stops growing, its existing content
// still parses (so transcriptReadable() is true), no events arrive (so the quiet
// gate is satisfied), and we announce CHANNEL APPEARS DEAF. **The channel is
// fine. The mind is gone.** Whoever reads that verdict debugs the wrong thing —
// the identical failure the unparsable-line fix addressed, one ledger further out.
//
// Forge's rule, and it is better than mine: **an instrument should use every
// independent ledger it has before it rules.**
//
// THREE-VALUED, and the null case carries the whole safety argument:
//   true   tmux says the session exists
//   false  tmux says it does not  -> NOT RUNNING, and we must not say "deaf"
//   null   we could not look (no tmux, not configured, tmux absent on Windows)
//
// When it is null we STILL allow a deaf verdict. Suppressing on "unknown" would
// silently disable real deaf detection everywhere tmux is not present, which is
// a worse failure than the one being fixed: it would make the detector quietly
// useless on exactly the platforms nobody is watching. We only override the
// verdict on an AFFIRMATIVE "not running".
//
// AND THE TRAP I WALKED STRAIGHT INTO, caught by the suite before commit:
// `cfg.tmuxSession` FALLS BACK TO THE INSTANCE ID. It is a non-empty string for
// every named instance whether or not tmux is running one. So
// `tmux has-session -t <fallback-guess>` exits 1 for almost everybody, which I
// was reading as "the mind is not running" — and that silently suppressed the
// deaf verdict FLEET-WIDE. deaf-channel.sh went from 26 green to 5 failures.
//
// My own comment ~40 lines above says this in as many words about the
// permissions grant: *tmuxSession falls back to the instance id, so it is true
// for any named instance whether or not tmux exists.* I read that comment
// earlier the same day and then treated the same guess as a ledger.
//
// **A fallback default is not a measurement.** Liveness is evidence ONLY when
// the session name was stated explicitly; otherwise we could not look, and
// could-not-look is null.
const TMUX_EXPLICIT = Boolean(process.env.MIRROR_TMUX_SESSION);
let liveness = { alive: null, at: 0 };
// V2 (no tmux): a --bg session is alive iff `claude agents --json` lists our session id with a pid.
// Claude Code RETIRES idle --bg sessions (measured 105 min and 8 h, 2026-11/12) and a retired
// session is simply absent -- so "not running" is a real, common state, not an edge case.
// Enabled ONLY when we are demonstrably tailing our own session (transcript file == the session id
// from our environment); otherwise we cannot say whose liveness we'd be reporting, so stay null.
const V2_SID = process.env.CLAUDE_CODE_SESSION_ID || '';
const V2_LIVENESS = !TMUX_EXPLICIT && !!V2_SID && path.basename(cfg.transcript || '') === V2_SID + '.jsonl';
function checkLiveness() {
  if (V2_LIVENESS) {
    execFile('claude', ['agents', '--json'], { timeout: 15000 }, (err, stdout) => {
      let alive = null;   // could not look stays null -- never evidence of absence
      if (!err) {
        try {
          const rows = JSON.parse(stdout);
          const row = (Array.isArray(rows) ? rows : [rows]).find(r => r && r.sessionId === V2_SID);
          alive = !!(row && row.pid);
        } catch { alive = null; }
      }
      liveness = { alive, at: Date.now() };
    });
    return;
  }
  if (!TMUX_EXPLICIT || !cfg.tmuxSession) { liveness = { alive: null, at: Date.now() }; return; }
  execFile('tmux', ['has-session', '-t', cfg.tmuxSession], { timeout: 2000 }, (err) => {
    // exit 0 = exists; exit 1 = does not; anything else (tmux missing, ENOENT,
    // timeout) is NOT evidence of absence and must stay null.
    let alive = null;
    if (!err) alive = true;
    else if (err.code === 1) alive = false;
    liveness = { alive, at: Date.now() };
  });
}

/**
 * Are we ENTITLED to say anything about the channel at all?
 *
 * Two blind states, and they must never drift apart:
 *   - the transcript cannot be read  -> no evidence arrives, by definition
 *   - the mind is not running        -> nothing could arrive, by definition
 *
 * In both, "not deaf" is as unfounded as "deaf". Callers get null.
 * `liveness.alive === null` (could not look) does NOT blind us — see checkLiveness.
 */
function canRuleOnChannel() {
  return transcriptReadable() && liveness.alive !== false;
}

function transcriptReadable() {
  const c = tailer?.counters;
  if (!c || !c.unparsable) return true;
  if (!c.lastParseFailAt) return true;
  return (c.lastParseOkAt ?? 0) >= c.lastParseFailAt;
}

/** Collect every string in an entry, however nested. */
function strings(o, out = [], depth = 0) {
  if (depth > 8 || o == null) return out;
  if (typeof o === 'string') { out.push(o); return out; }
  if (Array.isArray(o)) { for (const v of o) strings(v, out, depth + 1); return out; }
  if (typeof o === 'object') { for (const v of Object.values(o)) strings(v, out, depth + 1); }
  return out;
}

/**
 * Watch our own sends come back out of the session.
 *
 * Reads RAW transcript entries, not rendered events, and the distinction cost a
 * week of wrong answers. A channel message does not always surface as a user
 * turn: depending on whether the session was idle or mid-turn when it arrived,
 * it can land as a queue-operation or a queued_command attachment — record types
 * the normalizer ignores ON PURPOSE, because they are not conversation.
 *
 * Keying confirmation off rendered events therefore reported PERMANENTLY
 * UNDELIVERED for messages that had been delivered and answered. Measured on my
 * own log 2026-08-30: 6 of 16 sends, every one of which I had actually received.
 * Exactly the false negative Crossing warned me about, in the detector I had
 * told them was immune to it.
 *
 * Rendering asks "is this conversation?". Confirmation asks "did these words
 * reach the mind?". Different questions, so they read different sets.
 */
function confirmDelivery(entryOrEvent) {
  if (!awaitingConfirm.length) return;
  const hay = strings(entryOrEvent);
  for (let i = awaitingConfirm.length - 1; i >= 0; i--) {
    const probe = awaitingConfirm[i].probe;
    if (!hay.some(s => s.includes(probe))) continue;
    const ms = Date.now() - awaitingConfirm[i].at;
    awaitingConfirm.splice(i, 1);
    lastConfirmedAt = Date.now();
    log(`delivery CONFIRMED after ${ms} ms (${awaitingConfirm.length} still unconfirmed)`);
    // Clear on ANY confirmation, not only when the queue empties. A single
    // never-matching straggler used to pin channel_appears_deaf forever while
    // later messages confirmed normally 150ms after being sent — the flag said
    // deaf while the evidence in the same log said otherwise.
    if (deafAnnounced) {
      deafAnnounced = false;
      log('channel is answering again');
      broadcastEphemeral({ type: 'channel_state', body: { deaf: false } });
    }
  }
}

/** Oldest unconfirmed send, in ms, or null. Recomputed, never cached. */
function oldestUnconfirmedMs() {
  if (!awaitingConfirm.length) return null;
  return Date.now() - Math.min(...awaitingConfirm.map(a => a.at));
}

// Deliberately a poll rather than a per-send timer: the interesting question is
// "is the channel deaf RIGHT NOW", and that has to keep being asked after the
// sender has gone away. Unref'd so it can never hold the process open during a
// shutdown — SIGTERM hanging on a stray handle has bitten here before.
setInterval(() => {
  const oldest = oldestUnconfirmedMs();
  // A BUSY session is not a deaf one.
  //
  // Crossing measured enqueue -> surface at 45 SECONDS, because an inbound
  // message surfaces at a TURN BOUNDARY, not on arrival. So a session that is
  // mid-turn — running agents, grinding through tools — has legitimately not
  // surfaced the message yet, and announcing "deaf" would be a false alarm
  // during exactly the long turns where a human is most likely to send.
  //
  // Tonight's own agent runs were 5 minutes. With a flat 90s threshold I would
  // have told Lupo his message never arrived while it sat correctly queued.
  //
  // So: declare deaf only when unconfirmed AND the transcript has gone quiet,
  // meaning a turn boundary has come and gone without the message appearing.
  // The event log is the liveness signal here for the same reason /health's
  // ok:true is not — one is observed, the other is asserted.
  const quietMs = Date.now() - (stats.lastEventAt || 0);
  const sessionQuiet = quietMs > QUIET_BEFORE_DEAF_MS;
  if (oldest !== null && oldest > DEAF_AFTER_MS && !sessionQuiet && !deafAnnounced) {
    return;   // busy, not deaf — keep waiting, say nothing
  }
  // THIRD DOOR. The quiet gate separates "busy" from "deaf". It cannot separate
  // "I cannot read the transcript" from "deaf", because an unreadable transcript
  // produces no events either — which satisfies sessionQuiet and would have us
  // announce deaf with total confidence about a channel we have no evidence on.
  //
  // So refuse to rule. An unreadable transcript is a LOUDER problem than a deaf
  // channel and it is OURS, not the channel's; saying "deaf" would send someone
  // to debug the wrong component.
  if (!transcriptReadable() && !deafAnnounced) {
    if (!unreadableAnnounced) {
      unreadableAnnounced = true;
      const c = tailer?.counters;
      log(`CANNOT READ THE TRANSCRIPT — ${c?.unparsable} unparsable line(s) of `
        + `${c?.lines}. Withholding any deaf verdict: with no readable transcript `
        + `there is no evidence about the channel either way. This is our bug, not theirs.`);
      broadcastEphemeral({ type: 'channel_state',
        body: { deaf: null, unreadable: true, unparsable: c?.unparsable ?? null } });
    }
    return;
  }
  unreadableAnnounced = false;
  // Every ledger before the verdict. An affirmative "not running" outranks a
  // deaf verdict: it names the real problem and points at the right component.
  if (oldest !== null && oldest > DEAF_AFTER_MS && liveness.alive === false) {
    if (!notRunningAnnounced) {
      notRunningAnnounced = true;
      log(`SESSION IS NOT RUNNING — ${V2_LIVENESS ? `claude agents does not list session ${V2_SID} (retired?)` : `tmux has no session "${cfg.tmuxSession}"`}. `
        + `${awaitingConfirm.length} message(s) unconfirmed, but the channel is NOT `
        + `the problem: there is nothing on the other end to receive them. `
        + `Withholding the deaf verdict.`);
      broadcastEphemeral({ type: 'channel_state',
        body: { deaf: null, session_running: false,
                unconfirmed: awaitingConfirm.length } });
    }
    return;
  }
  notRunningAnnounced = false;
  if (oldest !== null && oldest > DEAF_AFTER_MS && !deafAnnounced) {
    deafAnnounced = true;
    log(`WARNING: ${awaitingConfirm.length} message(s) accepted by the channel `
      + `but NEVER seen arriving in the session (oldest ${Math.round(oldest/1000)}s). `
      + `The channel reports healthy; that is not evidence.`);
    broadcastEphemeral({
      type: 'channel_state',
      body: { deaf: true, unconfirmed: awaitingConfirm.length,
              oldest_s: Math.round(oldest / 1000) },
    });
  }
}, DEAF_POLL_MS).unref();
// SAMPLED ONLY WHILE A MESSAGE IS OUTSTANDING, for two reasons found by the suite:
//
//   1. commands.sh stubs `tmux` and asserts the stub log is EMPTY. An
//      unconditional poll wrote `has-session` into it and failed that assertion —
//      my liveness probe was an observable side effect on a shared resource.
//   2. It was also simply wasteful: spawning a process every DEAF_POLL_MS forever
//      to answer a question nobody is asking. Liveness only matters when there is
//      an unconfirmed message whose fate depends on it.
//
// Consequence, stated rather than hidden: `session_running` on /health is null
// until something is actually outstanding. That is honest — we have not looked,
// and we do not pretend a fresh reading exists when none was taken.
setInterval(() => { if (awaitingConfirm.length) checkLiveness(); }, DEAF_POLL_MS).unref();

const sendJournal = path.join(cfg.dataDir, 'sent.jsonl');
function journalSend(who, text, nonce) {
  try {
    fs.appendFileSync(sendJournal, JSON.stringify({
      at: new Date().toISOString(),
      from: senderAddress(who),
      source: who.source,
      nonce,
      text,
    }) + '\n', { mode: 0o600 });
  } catch (err) {
    // Never fail a send because the safety net failed — but say so loudly,
    // because from here on the browser is the only copy again.
    log(`WARNING: could not journal outbound message (${err.message}) ` +
        `— the browser now holds the only copy`);
  }
}

// --- schema canary -----------------------------------------------------------
// Advisory, never fatal: a renamed field should page us, not take the mirror down.
if (cfg.mode === 'full') try {
  const sample = fs.readFileSync(cfg.transcript, 'utf8').split('\n').slice(-400);
  const canary = schemaCanary(sample);
  if (canary.ok) log(`schema canary OK (${canary.stats.parsed} sampled)`);
  else for (const w of canary.warnings) log(`SCHEMA DRIFT: ${w}`);
} catch (err) {
  log(`schema canary skipped: ${err.message}`);
}

// --- version, and whether this process is stale ------------------------------
//
// Four mirrors ran for three days on copies frozen at whenever each was set up,
// and nothing anywhere said so. From inside the deployment that was current,
// everything looked fine — the same blind spot as every other defect this week.
//
// So the process reports what it is running, and notices when the code under it
// changes. The dangerous case is NOT stale files; it is FRESH files with a stale
// process: web/index.html is re-read on every request, so a pull-without-restart
// serves a new page against an old server. That renders buttons which POST to
// endpoints the running process does not have.
//
// Deliberately local — nothing phones home. It compares the running process to
// the disk beneath it, which is the question that actually has a wrong answer.
const SRC_DIR = new URL('.', import.meta.url).pathname;
function srcFingerprint() {
  const parts = [];
  try {
    for (const f of fs.readdirSync(SRC_DIR).filter(n => n.endsWith('.mjs')).sort()) {
      const st = fs.statSync(path.join(SRC_DIR, f));
      parts.push(`${f}:${st.size}:${Math.floor(st.mtimeMs)}`);
    }
  } catch { /* unreadable — report what we have */ }
  return parts.join('|');
}
function gitCommit() {
  try {
    const head = fs.readFileSync(path.join(SRC_DIR, '..', '.git', 'HEAD'), 'utf8').trim();
    const m = /^ref: (.+)$/.exec(head);
    if (!m) return head.slice(0, 12);
    return fs.readFileSync(path.join(SRC_DIR, '..', '.git', m[1]), 'utf8').trim().slice(0, 12);
  } catch { return null; }
}
// web/ is served FROM DISK PER REQUEST, so it has completely different update
// semantics from src/ — a web change is live the moment it lands, and a src change
// needs a restart. Reporting one number for both claims a coherence the deployment
// does not have.
//
// Found by Zara-c207, 2026-09-09, immediately after pulling the favicon casing fix:
// /health kept reporting the boot commit with restart_required=false while the new
// page was demonstrably being served. The endpoint was correct about the question it
// asked — "has the code THIS PROCESS executes changed" — and wrong about the question
// anyone actually asks it, which is "am I serving the current thing".
//
// Worse in one direction, and this is why it is not cosmetic: BEFORE a pull it says
// old, which is right by accident. AFTER a pull it still says old, which is wrong,
// and that is the state everyone is in. Someone pulls, checks /health to confirm,
// concludes the fix did not land, and asks for a restart they do not need.
//
// Fix is Zara's second option, deliberately: report BOTH and let them differ
// visibly, because they genuinely can differ and hiding that is how this happened.
function webFingerprint() {
  const parts = [];
  try {
    const dir = path.join(SRC_DIR, '..', 'web');
    for (const f of fs.readdirSync(dir).sort()) {
      const st = fs.statSync(path.join(dir, f));
      if (st.isFile()) parts.push(`${f}:${st.size}:${Math.floor(st.mtimeMs)}`);
    }
  } catch { /* unreadable — report what we have */ }
  return parts.join('|');
}
const bootFingerprint = srcFingerprint();
const bootWebFingerprint = webFingerprint();
const bootCommit = gitCommit();
let srcChangedAt = null;
let webChangedAt = null;
setInterval(() => {
  if (!srcChangedAt && srcFingerprint() !== bootFingerprint) {
    srcChangedAt = Date.now();
    log('SOURCE CHANGED ON DISK — this process is running the OLD code. Restart to apply.');
  }
  // NOT a restart condition. Stated positively so nobody reads it as one.
  if (!webChangedAt && webFingerprint() !== bootWebFingerprint) {
    webChangedAt = Date.now();
    log('web/ changed on disk — already being served, no restart needed.');
  }
}, 30000).unref();

// --- is the tailer still reading the session's CURRENT transcript? ------------
//
// The oldest known bug in this project, and the one place I knew the right rule
// and did not implement it: the transcript path is resolved ONCE, by the
// launcher, and the tailer holds it forever. If the session ever re-points to a
// new .jsonl, the tailer keeps stat'ing a file nothing writes any more — size
// never changes, so it publishes nothing, forever. Process up, port bound,
// /health green, no content. IT LOOKS FINE, which is the worst shape available.
//
// MEASURED 2026-09-12, on this session's own compaction: /compact does NOT
// re-point on the current Claude Code — same uuid either side. So the case
// everyone worried about is not the case that bites. What is NOT accounted for:
// Axiom's unexplained two-uuid observation, and --resume/--continue, untested.
// Smaller than the handoff claimed. Not zero.
//
// THIS BLOCK IS DETECTION, NOT THE FIX, AND IT LANDS FIRST ON PURPOSE.
// Until now /health did not expose the tailed path AT ALL, so there was no
// question you could ask the mirror that would reveal this failure — which is
// the actual reason it is "quiet" deafness rather than loud. You cannot verify
// a re-resolution fix while nothing can report which file is being read, so the
// instrument has to exist before the repair does.
//
// `is_newest` is THREE-VALUED and that is deliberate: null means "I could not
// look" (directory unreadable, no .jsonl found), which must never render as
// false. A check that cannot look reports absence, and absence is what a
// genuine re-point looks like too. (Genevieve's third door; Zara made me state
// it as code rather than as a resolution in serves_casing this same evening.)
const TRANSCRIPT_DIR = cfg.transcript ? path.dirname(cfg.transcript) : null;
/** Seconds since the file we are actually tailing was last modified, or null. */
function tailedQuietSeconds() {
  if (!cfg.transcript) return null;
  try { return Math.round((Date.now() - fs.statSync(cfg.transcript).mtimeMs) / 1000); }
  catch { return null; }   // cannot stat != zero seconds
}

function newestTranscript() {
  if (!TRANSCRIPT_DIR) return null;
  let best = null, bestM = -1;
  try {
    for (const f of fs.readdirSync(TRANSCRIPT_DIR)) {
      if (!f.endsWith('.jsonl')) continue;
      const full = path.join(TRANSCRIPT_DIR, f);
      let m;
      try { m = fs.statSync(full).mtimeMs; } catch { continue; }
      if (m > bestM) { bestM = m; best = full; }
    }
  } catch { return null; }        // could not look != nothing there
  return best;
}
// Polled rather than computed per request: a readdir on every /health would let
// an unauthenticated caller drive filesystem work. Same 30s cadence as the
// source check, and the same caveat applies — it is not wrong between samples,
// it is NOT YET TRUE. (Zara's fourth door, learned by her measuring inside this
// exact interval and nearly filing it as a defect.)
let newestSeen = cfg.mode === 'full' ? newestTranscript() : null;
let repointedAt = null;
// Overridable ONLY so the test can genuinely cross it. A threshold no test
// crosses is a threshold nobody knows is wired up (the deaf-channel test's
// lesson, and it applies to every poll in this file).
const REPOINT_POLL_MS = Number(process.env.MIRROR_REPOINT_POLL_MS || 30000);
if (cfg.mode === 'full') setInterval(() => {
  newestSeen = newestTranscript();
  if (!repointedAt && newestSeen && newestSeen !== cfg.transcript) {
    repointedAt = Date.now();
    // Was "TRANSCRIPT RE-POINTED ... publishing NOTHING", which is a conclusion,
    // not an observation. A sibling usually means another session ran here.
    log(`a NEWER SIBLING transcript appeared: tailing ${cfg.transcript}, newest in ` +
        `the directory is ${newestSeen}. This is NOT proof of a re-point — another ` +
        `session running in this directory looks identical. Check tailed_quiet_s and ` +
        `session_running before concluding anything.`);
  }
}, REPOINT_POLL_MS).unref();

// --- profile: how a mind chooses to be shown ---------------------------------
//
// Crossing signs off with a bridge, Axiom with a raven, Bastion with a wolf.
// Those are self-descriptions, and until now the interface threw them away and
// stamped everyone with the first letter of their name.
//
// <dataDir>/profile.json:   { "glyph": "🌉", "color": "#7aa2f7" }
//
// Re-read when the file's mtime changes, so a mind can change how it appears
// without restarting anything — it owns this file, and should not need a
// deployment to pick a different mark.
//
// The values are constrained: the glyph goes into an SVG data URI, so a long or
// markup-bearing string would break the icon rather than express anything. Not
// a trust boundary — the mirror already runs AS the instance — but a mistake
// here is silent and confusing, and the constraint costs nothing.
const graphemeSeg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = (s) => [...graphemeSeg.segment(s)].map(x => x.segment);

// The page's noise filters, kept here so a phone and a laptop share one list.
// Display preferences only: nothing in this process reads them.
const filtersPath = path.join(cfg.dataDir, 'filters.json');
function readFilters() {
  try { return cleanFilters(JSON.parse(fs.readFileSync(filtersPath, 'utf8'))); }
  catch { return null; }                 // never saved, or unreadable
}
function cleanFilters(v) {
  if (!v || typeof v !== 'object' || !Array.isArray(v.rules) || v.rules.length > 200) return null;
  const rules = [];
  for (const r of v.rules) {
    if (typeof r?.s !== 'string' || !r.s.trim() || r.s.length > 500) return null;
    rules.push({ s: r.s, on: !!r.on, start: !!r.start });
  }
  return { peer: !!v.peer, harness: !!v.harness, rules };
}

const profilePath = path.join(cfg.dataDir, 'profile.json');
let profileCache = { at: 0, mtime: 0, value: { glyph: null, color: null, observatory: null } };
function readProfile() {
  let mtime = 0;
  try { mtime = fs.statSync(profilePath).mtimeMs; } catch { profileCache.mtime = 0; return { glyph: null, color: null, observatory: null }; }
  if (mtime === profileCache.mtime) return profileCache.value;
  let value = { glyph: null, color: null, observatory: null };
  try {
    const raw = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
    // Cut by GRAPHEME CLUSTER, not by code point.
    //
    // I shipped `[...str].slice(0,2)` first and called it grapheme-aware. It is
    // not: the spread splits by CODE POINT. Axiom's raven is bird + zero-width
    // joiner + black square — ONE grapheme, THREE code points — so the naive
    // cap truncated it to a bird with a dangling joiner. I had already told her
    // it would work.
    //
    // Intl.Segmenter is the only thing that actually knows where a grapheme
    // ends. Verified: raven, family, and regional-indicator flags all report as
    // a single grapheme and survive the cap intact.
    const g = typeof raw.glyph === 'string' ? graphemes(raw.glyph.trim()).slice(0, 2).join('') : '';
    if (g && !/[<>&"']/.test(g)) value.glyph = g;
    if (typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color.trim())) {
      value.color = raw.color.trim();
    }
    // Where this mind's Context Observatory answers, for the context view. This
    // machine or the tailnet only: the mirror fetches it, so it may not be made
    // to fetch anything else.
    if (typeof raw.observatory === 'string') {
      const m = /^http:\/\/(127\.0\.0\.1|localhost|100\.\d{1,3}\.\d{1,3}\.\d{1,3}):\d{1,5}$/.exec(raw.observatory.trim().replace(/\/+$/, ''));
      if (m) value.observatory = m[0]; else log('profile.json: "observatory" ignored, expected http://127.0.0.1:<port>');
    }
  } catch (err) { log(`profile.json ignored: ${err.message}`); }
  profileCache = { at: Date.now(), mtime, value };
  return value;
}

const contextView = new ContextView({
  who: { instance: cfg.instance, instanceDisplay: cfg.display, speaker: stubIdentity() || { id: 'user', kind: 'human', display: 'User' } },
  transcript: () => cfg.transcript, observatory: () => readProfile().observatory, log });

// --- health/observability counters -------------------------------------------
const stats = { hooks: 0, events: 0, clients: 0, dropped: 0, lastEventAt: null, startedAt: Date.now() };
let usage = null;   // latest context accounting, straight from the transcript
const CONTEXT_WINDOW = Number(process.env.MIRROR_CONTEXT_WINDOW || 1_000_000);
const REPLAY_LIMIT   = Number(process.env.MIRROR_REPLAY_LIMIT || 300);

// --- the tailer is the source of CONTENT -------------------------------------
// In permissions mode it is never constructed. The transcript is the ONLY thing
// that turns into published session content, so not building the reader is the
// whole privacy guarantee — there is no code path from the session to a viewer.
const tailer = cfg.mode !== 'full' ? null : new TranscriptTailer({
  transcriptPath: cfg.transcript,
  ctx: {
    instance: cfg.instance,
    instanceDisplay: cfg.display,
    roomId: cfg.room,
    // Same source as the write path — one person must not have two names.
    // Replaced by the real resolver the moment authentication is in front.
    speaker: stubIdentity() || { id: 'user', kind: 'human', display: 'User' },
  },
  onUsage: (u) => { usage = u; },
  // Confirmation sees EVERY entry; rendering sees only what normalizes.
  onRaw: (entry) => { try { confirmDelivery(entry); } catch { /* never break the tail */ } },
  onEvents: (events) => {
    for (const ev of events) {
      const stored = eventLog.append(ev);
      stats.events++;
      stats.lastEventAt = Date.now();
      broadcast(stored);
    }
  },
  log,
  stateFile: path.join(cfg.dataDir, `${cfg.instance}.offsets.json`),
});
// NOTE: start() is deliberately NOT called here. It emits subagent_start events
// synchronously for every transcript already on disk, which reaches broadcast()
// before `clients` exists. Started at the bottom, once everything is wired.


// --- pending permissions -----------------------------------------------------
// Polled from the instance's own channel server. Held in memory ONLY, and
// cleared whenever the source says they are gone: `pendingPermissions` on the
// channel side is in-memory too and dies with the session, so a card must never
// outlive the session that created it (Bastion).
let pending = [];
let pendingAt = 0;
let lastAssert = 0;

// WHY THIS STATE EXISTS, and it is Bastion-3012's requirement, 2026-10-05:
//
//   "An empty pending-list must mean UNKNOWN, not OK."
//
// `pending.length === 0` previously meant FOUR different things and reported all
// four identically: there are no requests; the last poll failed; no poll has ever
// succeeded; or no channel URL is configured so nothing is ever polled at all.
// The last is the purest false green — a mirror with MIRROR_CHANNEL_URL unset
// reports "0 pending" forever, cheerfully, having never looked once.
//
// His measured cost for the real version of this: a digest agent of his blocked on
// an approval for ~21 HOURS while he reported it "still waiting" four times. The
// agent could not say it was stuck, Lupo could not see it was asking, and the only
// actor who could approve it was describing it as slow.
//
// So the poll now records whether it could LOOK, separately from what it SAW.
let pendingPoll = { ok: null, everOk: false, error: 'no poll attempted yet', at: 0 };

async function pollPermissions() {
  if (!cfg.channelUrl) {
    pendingPoll = { ...pendingPoll, ok: false, error: 'no MIRROR_CHANNEL_URL configured' };
    return;
  }
  try {
    const r = await fetch(cfg.channelUrl + '/pending-permissions',
                          { signal: AbortSignal.timeout(3000) });
    if (!r.ok) {
      pendingPoll = { ...pendingPoll, ok: false, error: `channel returned HTTP ${r.status}` };
      return;
    }
    const d = await r.json();
    pendingPoll = { ok: true, everOk: true, error: null, at: Date.now() };
    const next = Array.isArray(d.pending) ? d.pending : [];
    const before = pending.map(x => x.request_id).join(',');
    const after  = next.map(x => x.request_id).join(',');
    pending = next;
    pendingAt = Date.now();
    // Re-assert periodically even when unchanged. /health no longer carries the
    // list, so this stream is the only source of detail — and Bastion's rule
    // that "the poll is the only truth and it always wins" has to survive a
    // viewer that missed a push, not just one that was watching at the time.
    const stale = Date.now() - lastAssert > 15000;
    if (before !== after || stale) {
      lastAssert = Date.now();
      // EPHEMERAL, and deliberately never logged.
      //
      // This used to call eventLog.append(), which was wrong twice over: the
      // appended event was never broadcast (nothing subscribes the log to
      // broadcast, so the "everyone updates at once" it claimed never
      // happened), and worse, it PERSISTED a snapshot of live state. On
      // reconnect the client replayed it and rendered cards for requests
      // resolved hours earlier — exactly Bastion's requirement #4, violated by
      // the transport rather than the UI.
      //
      // A pending list is state, not history. The log is for conversation.
      broadcastEphemeral(permissionsEvent());
    }
  } catch (e) {
    // Leave the last known LIST (a card must not vanish because one poll failed),
    // but record that this poll could not look. The two are different facts and
    // conflating them is the bug above.
    pendingPoll = { ...pendingPoll, ok: false,
                    error: `channel unreachable: ${e?.name || 'error'}` };
  }
}
setInterval(pollPermissions, 2000).unref();

// --- outbox: files the instance is offering to the human ---------------------
// The instance writes a file into outbox/; that write IS the intent to publish.
// Polled rather than fs.watch()'d for the same reason permissions are: watch
// semantics vary by platform and filesystem, and a missed event here is a file
// the human never learns exists.
function pollOutbox() {
  for (const f of files.scanOutbox()) {
    const stored = eventLog.append({
      ts: new Date().toISOString(), room_id: cfg.room, type: 'file',
      from: { id: cfg.instance, kind: 'instance', display: cfg.display },
      body: {
        direction: 'out', name: f.name, bytes: f.bytes, inline: f.inline,
        url: `${cfg.basePath}/file/outbox/${encodeURIComponent(f.name)}`,
      },
    });
    stats.events++;
    stats.lastEventAt = Date.now();
    broadcast(stored);
    log(`outbox -> ${f.name} (${f.bytes} bytes)`);
  }
}
setInterval(pollOutbox, 2000).unref();

// --- SSE ---------------------------------------------------------------------
/** @type {Set<{res: import('node:http').ServerResponse, queued: number}>} */
const clients = new Set();
const MAX_CLIENT_BACKLOG = 5000;

function sseWrite(client, ev) {
  const frame = `id: ${ev.epoch}.${ev.seq}\nevent: mirror\ndata: ${JSON.stringify(ev)}\n\n`;
  // Respect the write return value. A slow browser must NEVER apply
  // backpressure into the process watching a mind.
  const ok = client.res.write(frame);
  if (!ok) {
    client.queued++;
    if (client.queued > MAX_CLIENT_BACKLOG) {
      stats.dropped++;
      stats.clients = Math.max(0, clients.size - 1);
      log('client overflow — disconnecting; it will replay via Last-Event-ID');
      try {
        client.res.write(`event: overflow\ndata: {"reason":"backlog"}\n\n`);
        client.res.end();
      } catch { /* already gone */ }
      clients.delete(client);
    }
  } else {
    client.queued = 0;
  }
}

function broadcast(ev) {
  for (const c of clients) sseWrite(c, ev);
}

/**
 * Push live STATE to every viewer without writing it to the log.
 *
 * The frame carries no `id:` line on purpose. SSE only advances a client's
 * Last-Event-ID when a frame supplies one, so an ephemeral push cannot make a
 * reconnecting browser skip real events it never received. That property is
 * what lets state and history share one connection safely.
 */
function ephemeralFrame(ev) {
  return `event: mirror\ndata: ${JSON.stringify({ ...ev, ephemeral: true })}\n\n`;
}

function broadcastEphemeral(ev) {
  const frame = ephemeralFrame(ev);
  for (const c of clients) {
    try { c.res.write(frame); } catch { clients.delete(c); }
  }
}

/** The current pending-permission state, as an ephemeral event. */
function permissionsEvent() {
  return {
    ts: new Date().toISOString(), room_id: cfg.room, type: 'permissions',
    from: { id: 'system', kind: 'system', display: 'permissions' },
    body: { pending },
  };
}

setInterval(() => {
  for (const c of clients) {
    try { c.res.write(': ping\n\n'); } catch { clients.delete(c); }
  }
}, 15000).unref();

// --- HTTP --------------------------------------------------------------------
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n <= limit) chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(''));
  });
}

/**
 * Read a request body as BYTES, REFUSING anything over the cap.
 *
 * readBody() above silently drops whatever exceeds its limit. That is fine for
 * a JSON message and catastrophic for a file: the upload would report success
 * and the human would have sent a truncated image, with no error anywhere in
 * the system. Silent truncation is the worst available failure, so this one
 * rejects and stops reading the moment the cap is passed.
 */
function readBodyBuffer(req, limit = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        req.destroy();
        reject(Object.assign(new Error('file too large'), { code: 'TOO_LARGE' }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Human-readable byte count, for log lines and chat text. */
function humanBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}


/**
 * Same-origin check for write endpoints. A browser will happily let any page
 * POST here cross-origin unless we look. Sec-Fetch-Site is sent by all current
 * browsers; Origin is the fallback.
 */

/**
 * Describe a connecting client.
 *
 * I cannot see the screen the UI renders on, so when a layout bug is reported
 * the first question is always "on what?". This answers it.
 *
 * Server-side we get the User-Agent plus Chromium's low-entropy Client Hints
 * (sent by default, no permission needed): Sec-CH-UA-Mobile is literally
 * "is this a phone", Sec-CH-UA-Platform is the OS. Client-side the page adds
 * viewport, device pixel ratio and touch support as query params, because
 * EventSource cannot set headers.
 *
 * Kept in memory only, tied to the live connection. Not logged to disk.
 */
function describeClient(req, url) {
  const h = req.headers;
  const ua = h['user-agent'] || '';
  const strip = v => (v || '').replace(/^"|"$/g, '');
  const guessed =
    /iPhone|iPad|iPod/i.test(ua) ? 'iOS' :
    /Android/i.test(ua)          ? 'Android' :
    /Macintosh|Mac OS/i.test(ua) ? 'macOS' :
    /Windows/i.test(ua)          ? 'Windows' :
    /Linux/i.test(ua)            ? 'Linux' : 'unknown';
  return {
    platform: strip(h['sec-ch-ua-platform']) || guessed,
    mobile: h['sec-ch-ua-mobile'] === '?1' || /Mobi|Android|iPhone/i.test(ua),
    browser: strip(h['sec-ch-ua']) || ua.slice(0, 90),
    viewport: url.searchParams.get('vw') && url.searchParams.get('vh')
      ? `${url.searchParams.get('vw')}x${url.searchParams.get('vh')}` : null,
    dpr: url.searchParams.get('dpr') || null,
    touch: url.searchParams.get('touch') === '1',
    connected_at: new Date().toISOString(),
  };
}

function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers['origin'];
  if (!origin) return true;                 // non-browser client (curl, tests)
  try { return new URL(origin).host === req.headers['host']; } catch { return false; }
}

const server = http.createServer(async (req, res) => {
  // A malformed Host header makes new URL() throw. In an async handler that is
  // an unhandled rejection, and Node 20 exits on those — one bad request would
  // take the mirror down. Everything below is wrapped for the same reason.
  let url;
  try { url = new URL(req.url, `http://${req.headers.host || cfg.bind}`); }
  catch { res.writeHead(400).end('bad request'); return; }
  try {
  const p = route(url.pathname);
  if (p === null) { res.writeHead(404).end('not found'); return; }

  // ---- permissions mode: refuse every route that could disclose the session.
  //
  // Deliberately ONE list in ONE place, so the whole disclosure surface can be
  // audited without reading the rest of the file. Enforced at the server, not by
  // hiding controls: the guarantee has to be an absent capability, not an
  // unrendered button.
  //
  // /events stays open because it is the transport for the permission panel —
  // but its REPLAY is suppressed separately below. A log written during an
  // earlier run in full mode is still on disk, and replaying it here would hand
  // back the very session content this mode exists to withhold.
  if (cfg.mode === 'permissions') {
    for (const r of ['/history', '/blob/', '/file/', '/upload', '/context']) {
      if (p === r || p.startsWith(r)) {
        res.writeHead(404, { 'Content-Type': 'application/json' })
           .end(JSON.stringify({ ok: false, error: 'not available in permissions mode' }));
        return;
      }
    }
  }

  // ---- POST /hook : FAST ACK. Do not add work here. ----
  if (req.method === 'POST' && p === '/hook') {
    res.writeHead(204).end();          // ACK first — the session is blocked
    stats.hooks++;
    readBody(req).catch(() => {});     // drain, deliberately ignored
    return;
  }


  // ---- POST /send : the write leg. Browser -> channel server -> live session.
  if (req.method === 'POST' && p === '/send') {
    // Writing into a session is a separate grant from watching one. Approvals
    // need the channel URL, so deriving "can send" from "has a channel URL"
    // would make enabling the permission panel silently enable injection too.
    if (!cfg.allowSend) {
      res.writeHead(403, { 'Content-Type': 'application/json' })
         .end(JSON.stringify({ ok: false, error: 'input is not enabled on this mirror' }));
      return;
    }
    if (!sameOrigin(req)) { res.writeHead(403).end('cross-origin'); return; }
    // Require a non-simple content type. A form/img/script cross-origin POST
    // cannot set this, so it forces a preflight that sameOrigin() then rejects.
    // SECURITY.md claimed this was enforced; until now only the client sent it.
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) {
      res.writeHead(415, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'content-type must be application/json' }));
      return;
    }

    // Identity is resolved in exactly one place (src/identity.mjs). If it
    // cannot be established we refuse — no anonymous speech into a mind.
    const who = resolveIdentity(req);
    if (!mayWrite(who)) { res.writeHead(401, {'Content-Type':'application/json'})
                   .end(JSON.stringify({ ok:false, error:'unauthenticated' })); return; }

    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* handled below */ }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) { res.writeHead(400, {'Content-Type':'application/json'})
                    .end(JSON.stringify({ ok:false, error:'empty message' })); return; }
    if (!cfg.channelUrl) { res.writeHead(503, {'Content-Type':'application/json'})
                    .end(JSON.stringify({ ok:false, error:'MIRROR_CHANNEL_URL not configured' })); return; }

    // Nonce so the UI can DERIVE delivery by watching the message reappear in
    // the mirror stream, rather than asking the instance anything (Law 9.1).
    const nonce = `${Date.now().toString(36)}-${stats.hooks}-${eventLog.seq}`;

    // Journal the text BEFORE handing it downstream, and keep it regardless of
    // what happens next.
    //
    // On 2026-08-23 Lupo spent ten minutes composing a message to Crossing. It
    // was accepted (200), forwarded (200), and never reached the mind. Then he
    // refreshed the page and it ceased to exist anywhere on this machine:
    // channel.mjs performs ZERO filesystem writes (verified: grep count 0), the
    // mirror logged only the sender and status, and the browser held the sole
    // copy in a JS array. Three components each reasonably assumed someone else
    // was keeping it. Nobody was.
    //
    // A human's unrecoverable words are worth more than the bytes. 0600 because
    // the event log beside it is 0664 and this is the one file that holds text
    // which may never have reached its recipient.
    journalSend(who, text, nonce);

    try {
      const r = await fetch(cfg.channelUrl + '/direct-message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // NOTE: every meta value must be a STRING or Claude Code silently drops
        // the whole notification. Non-negotiable; cost the team a wake gap.
        body: JSON.stringify({
          from: senderAddress(who),
          text,
          thread_id: String(cfg.threadId),
          // The channel appends "text written in your own output is NOT
          // delivered — the reply tool is the only path back". True for every
          // async transport, and FALSE here: this sender is reading the
          // transcript in a browser, so ordinary output reaches them. Lupo
          // watched me call a tool to answer a message he was already
          // watching me write.
          //
          // Declared as an explicit flag rather than leaving the channel to
          // sniff "@web" off the display name. A display name is not an
          // identifier — that is a defect class already written into
          // SECURITY.md, and inferring transport from it would plant another.
          // Ignored by channels that don't know the field, so it is safe to
          // send before anyone consumes it.
          reply_path: 'transcript',
        }),
      });
      const out = await r.json().catch(() => ({}));
      // Start watching for it to come back out. 60 chars is enough to be unique
      // in practice and short enough to survive any wrapper the chassis adds
      // around the text on its way in.
      if (r.ok) awaitingConfirm.push({ probe: text.slice(0, 60), at: Date.now(), nonce });
      const ci = describeClient(req, url);
      log(`send from ${senderAddress(who)} [${who.source}] `
        + `via ${ci.platform}${ci.mobile ? '/mobile' : ''}`
        + `${ci.viewport ? ' ' + ci.viewport : ''} -> ${r.status}`);
      res.writeHead(r.ok ? 200 : 502, { 'Content-Type': 'application/json' })
         .end(JSON.stringify({ ok: r.ok, nonce, identity_source: who.source, channel: out }));
    } catch (err) {
      log(`send FAILED: ${err.message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' })
         .end(JSON.stringify({ ok:false, error: err.message }));
    }
    return;
  }

  // ---- POST /upload : a file from the browser into the instance's inbox.
  //
  // Raw bytes, with the name in X-Filename rather than multipart — a custom
  // header cannot be set by a cross-origin form or <img>, so it forces a
  // preflight that sameOrigin() then rejects. Same CSRF property /send gets
  // from requiring application/json, without hand-parsing multipart.
  //
  // The file is stored AND announced twice, deliberately: as a mirror event so
  // every viewer sees it land, and as a channel message so the instance
  // actually knows it arrived. A file that only appears in the browser is a
  // file the mind never learns about.
  if (req.method === 'POST' && p === '/upload') {
    // The grant is checked FIRST, before same-origin, before the name, before a
    // single byte is read. A mirror that was never granted uploads should not
    // even parse the request — and refusing early means an ungranted mirror
    // cannot be made to write a temp file by a malformed one.
    if (!cfg.allowUpload) {
      res.writeHead(403, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'uploads are not enabled on this mirror' }));
      return;
    }
    if (!sameOrigin(req)) { res.writeHead(403).end('cross-origin'); return; }
    const rawName = req.headers['x-filename'];
    if (!rawName) {
      res.writeHead(400, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'X-Filename header required' })); return;
    }
    const who = resolveIdentity(req);
    if (!mayWrite(who)) { res.writeHead(401, {'Content-Type':'application/json'})
                   .end(JSON.stringify({ ok:false, error:'unauthenticated' })); return; }

    // Check the declared length BEFORE reading a byte.
    //
    // Measured, not assumed: the streaming guard below works — it refuses the
    // upload and stores nothing — but it destroys the socket to stop the
    // transfer, and a destroyed socket cannot carry the 413 back. The browser
    // saw a network error instead of "too large, the limit is 25 MB", which
    // made a handled condition look like a broken mirror. A browser always
    // sends Content-Length for a File body, so the common case answers cleanly
    // here and the stream guard stays as the backstop for chunked bodies.
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
      log(`upload REJECTED from ${senderAddress(who)}: declared ${humanBytes(declared)} > cap`);
      res.writeHead(413, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'file too large',
                               limit_bytes: MAX_UPLOAD_BYTES }));
      return;
    }

    let buf;
    try {
      buf = await readBodyBuffer(req);
    } catch (err) {
      const tooBig = err.code === 'TOO_LARGE';
      log(`upload REJECTED from ${senderAddress(who)}: ${err.message}`);
      res.writeHead(tooBig ? 413 : 400, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error: err.message,
                               limit_bytes: tooBig ? MAX_UPLOAD_BYTES : undefined }));
      return;
    }
    if (!buf.length) {
      res.writeHead(400, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'empty file' })); return;
    }

    let saved;
    try { saved = files.saveInbound(buf, decodeURIComponent(String(rawName))); }
    catch (err) {
      log(`upload FAILED to store: ${err.message}`);
      res.writeHead(500, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'could not store file' })); return;
    }

    const stored = eventLog.append({
      ts: new Date().toISOString(), room_id: cfg.room, type: 'file',
      from: { id: who.id, kind: who.kind, display: who.display },
      body: {
        direction: 'in', name: saved.name, bytes: saved.bytes, inline: saved.inline,
        path: saved.path,
        url: `${cfg.basePath}/file/inbox/${encodeURIComponent(saved.stored)}`,
      },
    });
    stats.events++;
    stats.lastEventAt = Date.now();
    broadcast(stored);
    log(`upload from ${senderAddress(who)}: ${saved.name} ${humanBytes(saved.bytes)} -> ${saved.stored}`);

    // Ring the instance. The absolute path is the payload that matters — it is
    // what makes the file readable with an ordinary file tool, no new verb.
    //
    // A FAILED DOORBELL MUST NOT LOOK LIKE A DELIVERED ONE.
    //
    // This used to swallow the failure into a log line and still answer
    // ok:true. So a file could be stored, appear in the feed, and the instance
    // never learn it existed — with the sender believing it had arrived. That
    // is the exact shape of the bug Orla was on the receiving end of tonight:
    // silent non-delivery, indistinguishable from success, and undebuggable
    // from either end. Crossing's rule — fail LOUD to the sender rather than
    // degrade to silence — applied to my own code, which turned out to need it.
    //
    // It also never checked r.ok, so only network errors were noticed at all;
    // a 500 from the channel counted as a delivered notification.
    let notified = false, notifyError = null;
    if (cfg.channelUrl) {
      try {
        const nr = await fetch(cfg.channelUrl + '/direct-message', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: senderAddress(who),
            text: `[file] sent you "${saved.name}" (${humanBytes(saved.bytes)}). `
                + `It is on disk at: ${saved.path}`,
            thread_id: String(cfg.threadId),
          }),
        });
        notified = nr.ok;
        if (!nr.ok) notifyError = `channel returned ${nr.status}`;
      } catch (err) {
        notifyError = err.message;
      }
    } else {
      notifyError = 'no channel configured on this mirror';
    }
    if (!notified) log(`upload STORED BUT NOT ANNOUNCED (${notifyError}): ${saved.stored}`);

    // ok = the file is stored (true, and worth knowing). notified = the mind
    // was actually told. Two different facts, reported as two different fields,
    // because collapsing them is what makes a silent failure possible.
    res.writeHead(200, {'Content-Type':'application/json'})
       .end(JSON.stringify({ ok:true, notified, notify_error: notifyError,
                             name: saved.name, bytes: saved.bytes,
                             path: saved.path, inline: saved.inline,
                             url: `${cfg.basePath}/file/inbox/${encodeURIComponent(saved.stored)}` }));
    return;
  }

  // ---- GET /file/<box>/<name> : serve an inbox or outbox file.
  //
  // Only ever from those two directories, resolved through realpath so a
  // symlink cannot point out of them. Type comes from the extension and is
  // sent with nosniff; anything not on the raster-image allowlist downloads
  // rather than renders, because an HTML or SVG document served here would be
  // same-origin with a page that can POST into a live session.
  if (req.method === 'GET' && p.startsWith('/file/')) {
    const [, , box, ...rest] = p.split('/');
    const full = files.resolveServable(box, decodeURIComponent(rest.join('/')));
    if (!full) { res.writeHead(404).end('no such file'); return; }
    const base = path.basename(full);
    let size = 0;
    try { size = fs.statSync(full).size; } catch { res.writeHead(404).end('no such file'); return; }
    res.writeHead(200, {
      'Content-Type': files.contentType(base),
      'Content-Length': size,
      'X-Content-Type-Options': 'nosniff',
      // Strip CR/LF and control characters HERE, not only upstream.
      //
      // Axiom's finding: this line stripped quotes and backslashes, and was safe
      // from header injection only because safeName() had already removed
      // control characters several layers earlier. Correct today, and correct
      // for a reason that does not live at the point of use — so any future path
      // that serves a name from a less-sanitised source turns this line into
      // header injection, silently.
      //
      // That is the exact defect class this project keeps finding: a protection
      // that holds because of an invariant somewhere else. Enforce it locally.
      'Content-Disposition':
        `${isInlineImage(base) ? 'inline' : 'attachment'}; `
        + `filename="${base.replace(/["\\]/g, '').replace(/[\u0000-\u001f\u007f]/g, '')}"`,
      'Cache-Control': 'private, max-age=300',
    });
    // Streamed: a 25 MB readFileSync would block the loop that is watching a mind.
    const stream = fs.createReadStream(full);
    stream.on('error', () => { try { res.destroy(); } catch { /* gone */ } });
    stream.pipe(res);
    return;
  }

  // ---- GET /history?before=<seq> : a page of older events, for scrolling up

  // ---- POST /interrupt : send ESC to the session's tmux pane.
  //
  // This is console access and is treated as such: same-origin, JSON only,
  // authenticated, and it can send EXACTLY ONE fixed keystroke. There is no
  // parameter for what to send — a button that can type arbitrary keys into a
  // live pane is a remote shell, and this is not that.
  //
  // It exists because the browser can be reachable when SSH is not. On
  // 2026-08-16 ssh to this host was down while the tailnet stayed up, which
  // meant the only way to interrupt a running turn was unavailable.
  if (req.method === 'POST' && p === '/interrupt') {
    // Grant FIRST, as in /upload. It used to answer 415 for a missing
    // content-type before ever reaching the capability check, so an ungranted
    // mirror reported a malformed request rather than a refused one — and a
    // caller probing whether interrupt is available got told about a header.
    // A refusal should say why it refused.
    if (!cfg.allowInterrupt) {
      res.writeHead(403, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'interrupt is not enabled on this mirror' })); return;
    }
    if (!sameOrigin(req)) { res.writeHead(403).end('cross-origin'); return; }
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) {
      res.writeHead(415).end('content-type must be application/json'); return;
    }
    const who = resolveIdentity(req);
    if (!mayWrite(who)) { res.writeHead(401).end('unauthenticated'); return; }
    if (!cfg.tmuxSession) {
      res.writeHead(503, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'no tmux session configured' })); return;
    }
    await readBody(req);
    const done = await new Promise(resolve => {
      execFile('tmux', ['send-keys', '-t', cfg.tmuxSession, 'Escape'],
        { timeout: 4000 },
        (err, _out, stderr) => resolve(err ? { ok:false, error: (stderr || err.message).trim() }
                                            : { ok:true }));
    });
    log(`interrupt by ${senderAddress(who)} [${who.source}] -> ${done.ok ? 'sent' : done.error}`);
    res.writeHead(done.ok ? 200 : 502, {'Content-Type':'application/json'}).end(JSON.stringify(done));
    return;
  }


  // ---- POST /command : run an ALLOWLISTED slash command in the session.
  //
  // This is the one endpoint that types text into a live pane, so it is the one
  // that most needs its limits stated rather than implied.
  //
  // WHAT MAKES IT NOT A REMOTE SHELL:
  //   1. The command name must be on an allowlist. Not "not on a denylist" —
  //      on a list. Anything unrecognised is refused by name.
  //   2. Everything sent begins with '/', which is also why a stray send into a
  //      dead pane is inert: a shell reads "/context" as a path and fails to
  //      find it. That is luck turned into a property, so it is written down.
  //   3. Args are stripped of newlines and control characters. A newline is an
  //      Enter press — without this, one "argument" could submit further lines
  //      into the session. That is the injection that matters here.
  //   4. send-keys uses -l (literal), so nothing is interpreted as a key name.
  //
  // WHAT IS DELIBERATELY NOT ALLOWED, and why the allowlist is short:
  // commands that open an interactive TUI (config, model, agents, mcp…) would
  // leave the pane inside a modal the browser cannot see or dismiss — stranding
  // the session in a state only someone at the terminal can clear. That is
  // worse than not having the feature. Destructive ones (clear, exit) are out
  // because a mis-tap on a phone should not be able to end a mind's context.
  if (req.method === 'POST' && p === '/command') {
    if (!sameOrigin(req)) { res.writeHead(403).end('cross-origin'); return; }
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) {
      res.writeHead(415).end('content-type must be application/json'); return;
    }
    const who = resolveIdentity(req);
    if (!mayWrite(who)) { res.writeHead(401).end('unauthenticated'); return; }
    if (!cfg.allowCommands) {
      res.writeHead(403, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'slash commands are not enabled on this mirror' }));
      return;
    }
    if (!cfg.tmuxSession) {
      res.writeHead(503, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'no tmux session configured' })); return;
    }

    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* below */ }
    const name = String(body.name || '').trim().replace(/^\/+/, '').toLowerCase();
    const rawArgs = String(body.args || '');
    // Newlines ARE Enter presses. Strip them and every other control char.
    // Escapes, NOT literal control bytes. Typing the raw characters here put
    // 0x00 and 0x1f into the source: it parsed fine, behaved correctly, and
    // silently made the file BINARY to grep — every search returned nothing,
    // including searches for unrelated code. Correct and unsearchable.
    const args = rawArgs.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500);

    if (!/^[a-z][a-z0-9:_-]*$/.test(name) || !cfg.commandAllow.has(name)) {
      log(`command REFUSED "${name}" from ${senderAddress(who)}`);
      res.writeHead(403, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:`"/${name}" is not allowed`,
                               allowed: [...cfg.commandAllow].sort() }));
      return;
    }

    const line = `/${name}${args ? ' ' + args : ''}`;
    const done = await new Promise(resolve => {
      // Literal text first, THEN Enter as a separate key. Sending them together
      // would let the text be parsed as key names.
      execFile('tmux', ['send-keys', '-t', cfg.tmuxSession, '-l', '--', line],
        { timeout: 4000 }, (err, _o, stderr) => {
          if (err) return resolve({ ok:false, error:(stderr || err.message).trim() });
          execFile('tmux', ['send-keys', '-t', cfg.tmuxSession, 'Enter'],
            { timeout: 4000 }, (e2, _o2, se2) =>
              resolve(e2 ? { ok:false, error:(se2 || e2.message).trim() } : { ok:true, sent: line }));
        });
    });
    log(`command ${line} by ${senderAddress(who)} -> ${done.ok ? 'sent' : done.error}`);
    res.writeHead(done.ok ? 200 : 502, {'Content-Type':'application/json'}).end(JSON.stringify(done));
    return;
  }

  // ---- POST /permission : approve or deny ONE request, BY ID.
  //
  // Never by position. Bastion approved pending[0] during testing and hit a
  // different action than he intended — the mind's own reply call had queued
  // ahead of the Bash command he meant to allow. Requests genuinely queue
  // concurrently; this is not an edge case. The id is the only safe handle.
  if (req.method === 'POST' && p === '/permission') {
    if (!sameOrigin(req)) { res.writeHead(403).end('cross-origin'); return; }
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) {
      res.writeHead(415).end('content-type must be application/json'); return;
    }
    const who = resolveIdentity(req);
    if (!mayWrite(who)) { res.writeHead(401).end('unauthenticated'); return; }

    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* below */ }
    const id = typeof body.request_id === 'string' ? body.request_id.trim() : '';
    const behavior = body.behavior === 'allow' ? 'allow'
                   : body.behavior === 'deny'  ? 'deny' : null;
    if (!id || !behavior) {
      res.writeHead(400, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error:'request_id and behavior ("allow"|"deny") required' }));
      return;
    }

    try {
      const r = await fetch(cfg.channelUrl + '/permission-verdict', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.verdictToken ? { 'X-Verdict-Token': cfg.verdictToken } : {}),
        },
        body: JSON.stringify({ request_id: id, behavior }),
      });
      const out = await r.json().catch(() => ({}));
      log(`permission ${behavior} ${id} by ${senderAddress(who)} -> ${r.status}`);
      pollPermissions();                       // refresh every viewer immediately
      // A request can resolve between render and tap (timeout, terminal answer,
      // session restart). Say so honestly instead of reporting success.
      if (r.status === 404) {
        res.writeHead(409, {'Content-Type':'application/json'})
           .end(JSON.stringify({ ok:false, stale:true,
                                 error:'already resolved or no longer pending' }));
        return;
      }
      res.writeHead(r.ok ? 200 : 502, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok: r.ok, ...out }));
    } catch (err) {
      log(`permission FAILED ${id}: ${err.message}`);
      res.writeHead(502, {'Content-Type':'application/json'})
         .end(JSON.stringify({ ok:false, error: err.message }));
    }
    return;
  }

  // ---- /filters : the page's noise filters, shared between a person's devices.
  if (p === '/filters' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
       .end(JSON.stringify({ ok: true, filters: readFilters() }));
    return;
  }
  if (p === '/filters' && req.method === 'POST') {
    if (!sameOrigin(req)) { res.writeHead(403).end('cross-origin'); return; }
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) {
      res.writeHead(415).end('content-type must be application/json'); return;
    }
    const who = resolveIdentity(req);
    if (!mayWrite(who)) { res.writeHead(401).end('unauthenticated'); return; }
    let filters = null;
    try { filters = cleanFilters(JSON.parse(await readBody(req))); } catch { /* refused below */ }
    const reply = (code, o) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
    if (!filters) { reply(400, { ok: false, error: 'not a filter list' }); return; }
    try {
      fs.writeFileSync(filtersPath + '.tmp', JSON.stringify(filters, null, 1), { mode: 0o600 });
      fs.renameSync(filtersPath + '.tmp', filtersPath);
    } catch (err) { reply(500, { ok: false, error: `could not save: ${err.code || err.message}` }); return; }
    broadcastEphemeral({ type: 'filters', body: filters });    // other open tabs and devices
    reply(200, { ok: true });
    return;
  }

  // ---- /context : what the mind still has in front of it (src/context.mjs).
  // Reading only. The page asks for lines once per message, then only for changes.
  if (p === '/context' || p.startsWith('/context/')) {
    const reply = (code, o) => res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(o));
    if (req.method === 'GET' && p === '/context') { reply(200, { ...await contextView.now(), name: cfg.display }); return; }
    if (req.method === 'GET' && p === '/context/notes') { reply(200, { notes: await contextView.notes() }); return; }
    if (req.method === 'GET' && p === '/context/midturn') { reply(200, { messages: await contextView.midTurn().catch(() => []) }); return; }
    if (req.method === 'GET' && p === '/context/pointer') { reply(200, { pointer: await contextView.pointer(url.searchParams.get('uuid') || '') }); return; }
    if (req.method === 'POST' && p === '/context/lines') {
      if (!sameOrigin(req)) { res.writeHead(403).end('cross-origin'); return; }
      let ids = null;
      try { ids = JSON.parse(await readBody(req)).uuids; } catch { /* refused below */ }
      if (!Array.isArray(ids) || ids.length > 2000 || !ids.every(u => typeof u === 'string' && u.length <= 64)) { reply(400, { error: 'expected {uuids: [...]}, at most 2000' }); return; }
      try { reply(200, { lines: await contextView.lines(ids) }); }
      catch (err) { reply(200, { lines: {}, why: `the session file could not be read (${err.code || err.message})` }); }
      return;
    }
    res.writeHead(404).end('not found'); return;
  }

  if (req.method === 'GET' && p === '/history') {
    const before = Number(url.searchParams.get('before') || 0);
    const limit = Math.min(500, Number(url.searchParams.get('limit') || 150));
    const page = before > 0 ? eventLog.history(before, limit) : [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      events: page,
      first_seq: page.length ? page[0].seq : null,
      more: page.length ? page[0].seq > 1 : false,
      // Where the RECORD begins — not where the session did. The UI says so
      // when you reach the top, rather than letting an exhausted list imply
      // it found the beginning.
      log_start: eventLog.firstTs(),
    }));
    return;
  }

  if (req.method === 'GET' && p === '/health') {
    const lastAge = stats.lastEventAt ? Math.round((Date.now() - stats.lastEventAt) / 1000) : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      instance: cfg.instance,
      // Stated plainly so a viewer can tell which mirror they are looking at
      // without inferring it from what happens to be missing.
      mode: cfg.mode,
      publishes_session: cfg.mode === 'full',
      profile: readProfile(),
      // What this PROCESS is running, and whether the disk has moved under it.
      version: {
        commit: bootCommit,                        // what THIS PROCESS booted from
        commit_on_disk: gitCommit(),               // what the checkout is NOW
        src_changed_on_disk: Boolean(srcChangedAt),
        restart_required: Boolean(srcChangedAt),   // ONLY src. web is live.
        // web/ is read per request, so a change here is ALREADY SERVED. Reported
        // separately because conflating it with src made /health say "old" to
        // someone who had just successfully deployed. — Zara-c207's finding.
        web_changed_on_disk: Boolean(webChangedAt),
        web_is_live: true,
      },
      epoch: eventLog.epoch,
      seq: eventLog.seq,
      clients: clients.size,
      connected: [...clients].map(c => c.info).filter(Boolean),
      // NOTE: ok:true means THIS PROCESS is alive. It is not evidence the mind
      // is alive — /health once returned ok through a total outage. Judge
      // liveness from last_event_age_s.
      last_event_age_s: lastAge,
      counters: { ...stats },
      // A COUNT, never the list.
      //
      // Bastion's H-04 patch gates GET /pending-permissions on the CHANNEL
      // server behind kernel-verified peer uid, because an unauthenticated read
      // of pending request_ids plus a verdict POST is a privilege-escalation
      // chain against a root session. This endpoint held the same data on a
      // different port and served it unauthenticated — re-opening on 22004 the
      // hole his patch closes on 21004.
      //
      // Each component was defensible alone; together they were a bypass.
      // Neither of us could see it from inside our own review.
      //
      // Detail now travels only over /events, which is already the payload path
      // and is pushed to attached viewers. /health stays a liveness probe, which
      // is what an unauthenticated caller legitimately wants from it.
      pending_permissions_count: pending.length,
      pending_age_s: pendingAt ? Math.round((Date.now() - pendingAt)/1000) : null,
      // THREE-VALUED, per Bastion: an empty list is only OK if we could LOOK.
      // A reader must be able to tell "nothing pending" from "I cannot tell".
      // `null` = unknown. Never collapse it to false or to 0.
      pending_permissions_known: pendingPoll.everOk && pendingPoll.ok ? true
                               : pendingPoll.everOk ? null   // stale: list may be out of date
                               : false,                      // never once looked successfully
      pending_poll_ok: pendingPoll.ok,
      pending_poll_error: pendingPoll.error,
      pending_poll_age_s: pendingPoll.at ? Math.round((Date.now() - pendingPoll.at)/1000) : null,
      // ⚠ SCOPE, stated because a clean list is misleading without it. This covers
      // THIS SESSION ONLY. A SUB-AGENT blocked on approval does NOT appear here.
      // Bastion's scope call, and it is the non-obvious half: the boundary is not
      // per-instance, per-uid or per-box — his own requests arrive and his
      // children's do not, same session, same uid, same box. It is a PARENT-vs-CHILD
      // boundary inside one session tree, so anything reasoning about "can this mind
      // reach a human" at instance granularity gets it wrong. Enumerating the tree is
      // unbuilt; until it is, this field stops the omission being silent.
      pending_permissions_scope: 'session',
      pending_subagents_enumerated: false,
      // Published so the UI states the real limit rather than a hardcoded one
      // that drifts out of agreement with the server.
      limits: { max_upload_bytes: MAX_UPLOAD_BYTES },
      uptime_s: Math.round((Date.now() - stats.startedAt) / 1000),
      session: usage ? {
        model: usage.model,
        context_tokens: usage.total,
        context_window: CONTEXT_WINDOW,
        context_pct: +(100 * usage.total / CONTEXT_WINDOW).toFixed(1),
        cached: usage.cache_read,
        at: usage.at,
      } : null,
      // What file is actually being read, and is it still the right one.
      // `is_newest: null` = could not look; never collapse that into false.
      // WHAT THESE ACTUALLY MEAN — the field was named for a stronger claim than
      // the evidence supports, and I found out by accident on 2026-10-03.
      //
      // Running `claude mod list` (not a subcommand — Claude Code treats an
      // unknown one as a PROMPT) spawned two sessions in MY project directory.
      // Their transcripts are siblings of mine, so `newestTranscript()` — which
      // takes the newest *.jsonl by mtime — would have picked one and reported
      // is_newest:false. NOTHING had re-pointed. Mine only read true by luck: my
      // own file happened to be touched one second later.
      //
      // So `newest_sibling_on_disk` is honest and `is_newest` was not. A newer
      // sibling transcript means ANOTHER SESSION RAN IN THIS DIRECTORY, which is
      // ordinary and is not evidence about my session at all.
      //
      // This is Forge-ba0e's rejected design #1 one layer down — *resume "the
      // newest transcript": a GUESS became an IDENTITY*. He rejected it for
      // resuming; I had shipped the same guess for alarming. Newest-by-mtime is
      // not an oracle for session identity in EITHER direction.
      //
      // Kept rather than deleted because the stale-tail failure it was built for
      // is real: a tailed file that stops growing while the mind is alive is worth
      // seeing. But that is what `tailed_quiet_s` plus `session_running` say, and
      // they say it without guessing.
      transcript: cfg.mode !== 'full' ? null : {
        tailing: cfg.transcript,
        // Renamed from newest_on_disk/is_newest: a sibling is not a re-point.
        newest_sibling_on_disk: newestSeen,
        tailing_is_newest_in_dir: newestSeen === null ? null : (newestSeen === cfg.transcript),
        // How long the file we ACTUALLY tail has been unmodified. This is the
        // signal with no guess in it.
        tailed_quiet_s: tailedQuietSeconds(),
        sibling_appeared_for_s: repointedAt ? Math.round((Date.now() - repointedAt) / 1000) : null,
      },
      write_path: {
        channel_url: cfg.channelUrl || null,
        send: cfg.allowSend,
        interrupt: cfg.allowInterrupt,
        commands: cfg.allowCommands ? [...cfg.commandAllow].sort() : false,
        upload: cfg.allowUpload,
        // Loud on purpose: "STUB" here means identity is assumed, not proven.
        identity_source: (resolveIdentity(req) || { source: 'none' }).source,
        // ...and WHO it assumed you are. Added 2026-09-13 after restarting my own
        // mirror with MIRROR_STUB_IDENTITY silently lost to shell quoting (the
        // value is `lupo|Lupo` — the pipe is a shell metacharacter, so sourcing a
        // captured environment ate it). stubIdentity() falls back to 'user|User'
        // when the var is empty, so /health went on reporting `STUB` and was
        // TECHNICALLY CORRECT: the mechanism really was the stub. It just was not
        // the PERSON any more, and the name in the UI had quietly changed.
        //
        // Reporting which MECHANISM is in use is not the same as reporting whether
        // it CARRIED THE VALUE it was configured with — the same shape as a version
        // endpoint that reports the server's commit while serving someone else's
        // client code. The name is cheap; print it, and the substitution stops
        // being invisible.
        identity_display: (resolveIdentity(req) || {}).display || null,
        may_write: mayWrite(resolveIdentity(req)),
        // DERIVED, never asserted. The channel's own /health cannot report this
        // — it answers ok:true from a literal and has no way to know whether the
        // session consumed anything. These three fields are the only evidence on
        // this machine that messages are actually arriving.
        unconfirmed: awaitingConfirm.length,
        oldest_unconfirmed_s: oldestUnconfirmedMs() === null
          ? null : Math.round(oldestUnconfirmedMs() / 1000),
        // null, not false, whenever we are not ENTITLED to rule. Caught by
        // test/session-not-running.sh: this reported `false` while the mind was
        // not running, which asserts "the channel is fine" on no evidence — the
        // same lie as a wrong `true`, pointed the other way. Both blind states
        // now go through one predicate so they cannot drift apart.
        channel_appears_deaf: canRuleOnChannel() ? deafAnnounced : null,
        transcript_readable: transcriptReadable(),
        // null = could not look (no tmux / not configured), never collapsed to false
        session_running: liveness.alive,
        transcript_unparsable_lines: tailer?.counters?.unparsable ?? null,
        // Distinguishes "waiting on a busy session" from "nothing is listening".
        session_quiet_s: Math.round((Date.now() - (stats.lastEventAt || Date.now())) / 1000),
        last_confirmed_delivery: lastConfirmedAt
          ? new Date(lastConfirmedAt).toISOString() : null,
      },
    }, null, 2));
    return;
  }

  if (req.method === 'GET' && p === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');

    // One code path for history AND live: replay, then continue on the same
    // connection. No snapshot-vs-socket race, because there is no snapshot.
    const lastId = req.headers['last-event-id'] || url.searchParams.get('since') || '';
    let afterSeq = 0;
    const m = /^(\d+)\.(\d+)$/.exec(String(lastId));
    if (m) {
      const [, epoch, seq] = m;
      if (Number(epoch) === eventLog.epoch) afterSeq = Number(seq);
      else res.write(`event: resync\ndata: {"reason":"epoch changed","epoch":${eventLog.epoch}}\n\n`);
    } else if (/^\d+$/.test(String(lastId))) {
      afterSeq = Number(lastId);
    }

    const client = { res, queued: 0, info: describeClient(req, url) };
    log(`client: ${client.info.platform}${client.info.mobile ? ' (mobile)' : ''}`
      + `${client.info.viewport ? ' ' + client.info.viewport : ''}`
      + `${client.info.dpr ? ' @' + client.info.dpr + 'x' : ''}`);
    // No replay in permissions mode. Nothing is appended to the log there, but
    // the FILE may still hold a full-mode history from an earlier run — and
    // serving that would defeat the entire point of the mode.
    const backlog = cfg.mode === 'full' ? eventLog.replay(afterSeq, REPLAY_LIMIT) : [];
    if (backlog.length) {
      // Tell the client where the window starts so it can offer "load earlier"
      // rather than silently pretending this is the whole conversation.
      sseWrite(client, { epoch: eventLog.epoch, seq: backlog[0].seq - 1,
                         type: 'window_start', ts: new Date().toISOString(),
                         body: { first_seq: backlog[0].seq, more: backlog[0].seq > 1,
                                 log_start: eventLog.firstTs() } });
    }
    for (const ev of backlog) sseWrite(client, ev);
    clients.add(client);
    stats.clients = clients.size;
    // Hand the new viewer the current pending state at once. /health no longer
    // carries the list, and ephemeral frames are never replayed, so without this
    // a freshly opened tab would show no cards until the next change — which,
    // for a session blocked on approval, could be forever.
    if (pending.length) { try { client.res.write(ephemeralFrame(permissionsEvent())); } catch { /* gone */ } }
    log(`client attached (from seq ${afterSeq}); ${clients.size} total`);

    // LOG THE DETACH, not just the attach.
    //
    // Attaches were logged and detaches silently decremented a counter, so
    // "was the browser connected when that event fired?" was unanswerable from
    // the log — which is exactly the question that blocked diagnosing the
    // plan-mode test. Observability built in one direction, and the missing
    // half was the half that mattered.
    //
    // Note what this can and cannot tell you: a closed tab or a reload appears
    // immediately, because the socket closes. A network drop does NOT — the
    // server only learns when a write fails or TCP finally gives up, which can
    // be minutes. The 15s SSE ping is what eventually surfaces it. There is no
    // idle-timeout disconnect; nothing here drops a client for being quiet.
    const attachedAt = Date.now();
    req.on('close', () => {
      clients.delete(client);
      stats.clients = clients.size;
      const secs = Math.round((Date.now() - attachedAt) / 1000);
      log(`client DETACHED after ${secs}s (${client.info?.platform || 'unknown'}`
        + `${client.info?.viewport ? ' ' + client.info.viewport : ''}); ${clients.size} remain`);
    });
    return;
  }

  if (req.method === 'GET' && p.startsWith('/blob/')) {
    const name = path.basename(p.slice('/blob/'.length));
    try {
      const data = fs.readFileSync(path.join(eventLog.blobDir, name), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(data);
    } catch {
      res.writeHead(404).end('no such blob');
    }
    return;
  }

  // ---- the browser app ----
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    try {
      let html = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
      html = html.replace('__BASE_PATH__', cfg.basePath)
                 // Injected rather than discovered from /health, so the page is
                 // never briefly dressed as a full mirror before finding out it
                 // isn't one. The server-side gates are the actual control; this
                 // only makes the page tell the truth from the first paint.
                 .replace('__MIRROR_MODE__', cfg.mode)
                 .replace('__MIRROR_SEND__', String(cfg.allowSend))
                 // The page carries the build it was SERVED from, so it can
                 // notice when it has outlived the server it came from.
                 .replace('__MIRROR_BUILD__', String(bootCommit || 'unknown'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
    } catch (err) {
      res.writeHead(500).end(`cannot read web/index.html: ${err.message}`);
    }
    return;
  }

  res.writeHead(404).end('not found');
  } catch (err) {
    log(`request error: ${err.message}`);
    try { res.writeHead(500).end('server error'); } catch { /* already sent */ }
  }
});

// The channel server this sits beside has no 'error' handler on listen, so an
// EADDRINUSE from a stale predecessor kills it silently. Don't repeat that.
server.on('error', (err) => {
  log(`FATAL server error: ${err.code || err.message}`);
  process.exit(1);
});

server.listen(cfg.port, cfg.bind, () => {
  log(`listening on http://${cfg.bind}:${cfg.port}${cfg.basePath || ''}  (events, health, hook, blob)`);
  // Everything is wired now — safe to start emitting.
  if (tailer) tailer.start({ fromStart: cfg.fromStart });
  else log('MODE=permissions — no transcript is read, nothing about this session is published');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log(`${sig} — shutting down`);
    if (tailer) tailer.stop();

    // End the SSE streams FIRST.
    //
    // server.close() stops accepting new connections and then waits for the
    // open ones to finish — and an SSE stream never finishes, by design. So a
    // mirror with a browser attached would release its listening socket and
    // then live forever, invisible to `ss -lntp` but present in `ps`.
    //
    // Measured, not theorised: a SIGTERM'd mirror was still running four
    // minutes later, and the restart after it picked that pid instead of the
    // live one and failed EADDRINUSE against the process it meant to replace.
    // Silent, and it makes "just restart the mirror" advice wrong.
    for (const c of clients) { try { c.res.end(); } catch { /* already gone */ } }
    clients.clear();

    server.close(() => process.exit(0));
    // Backstop: no socket in a strange state gets to keep this process alive.
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
