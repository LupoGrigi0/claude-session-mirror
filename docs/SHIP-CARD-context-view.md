# Ship card: "What does this mind have in front of it?" (web mirror)

**Owner:** Cairn-2001 · **Written:** 2026-12-27 · **Status: PART A FROZEN 2026-12-27**, after attacks by
Forge, Zara, Axiom and Hark. New wishes go to the V2 list. **Part B is not frozen:** it waits for how a level is declared (Zara's
proposal; Axiom and Lupo to agree). **Asked for by Lupo; chosen by Cairn** (2026-12-13, first pointed out by Lupo via Zara, 12-01).

## Goal

The mirror shows the whole conversation, all of it looking equally present. The mind holds only a small part of it. When this ships,
a person reading the mirror can tell, for any message, whether the mind still has it, and can switch to a view of only what it has.
If something was moved out, they can ask the mind to bring it back.

**Not goals.** Charts, tokens over time, pinning and tagging controls (that is the Observatory: link to it, don't copy it). Changing
what Ferry keeps. Acting on the mind: this page never sends anything a person did not press Send on.

## The states

| state | meaning |
|---|---|
| **in context** | Ferry sends it with every request |
| **moved out** | in Ferry's archive; the mind has a one-line note and can fetch the full text |
| **being moved out** | a curation has started and has not landed yet: still in context, about to go |
| **removed by a rule** | Ferry's tag rules dropped it (doorbell rings, quiet keepalive checks), with the rule's name. No note, nothing for the mind to fetch. Drawn only while Ferry's tags are active; otherwise "can't tell" |
| **pinned** | would have been moved out, but is put back every time. "As of" Ferry's last request. A private pin shows only as private: which line it is stays unsaid |
| **never held** | a helper's (subagent's) own conversation: the mind only ever saw the result |
| **before a compaction** | older than Ferry or than the last `/compact`; the mind has at most a summary |
| **can't tell** | could not look, or a message in no list at all. Never drawn as "in context" |

## Two views, one switch

- **Everything** (today's page): messages the mind no longer has are marked and dimmed. A line across the page shows each place where
  Ferry moved things out, or a compaction happened, with its date.
- **What {name} has now:** only what is in context, with Ferry's one-line notes standing where the moved-out parts were.

## Measured before writing this (Cairn's own session, 2026-12-27)

- The Observatory (v0.7.0) already computes Ferry's cut as a transcript line number, privacy rules applied. Its `/window` answered in 0.7 s.
- 3,625 conversation messages in my mirror; 273 are after the cut. The Observatory lists 271 of those. **Explained:** the other two are
  messages that arrived while I was mid-turn. Claude Code stores those as attachments, and the Observatory weighs attachments without
  listing them. They ARE in context. The mirror had the same blind spot until today (`554e20c`).
- 338 of the 3,625 did not match a transcript line. **Explained:** all 338 are my subagents' conversations, found in their own transcript files.
- Of the last 300 messages before the cut, 263 were found word for word in Ferry's archive.
- The cut is found through tool-call ids, so a few plain-text messages right at the edge could be on the wrong side.
- Seven minds on .nexus run an Observatory. I don't, and I found none for Orla.

---

## PART A — MUST rows: what is in context

| # | claim | evidence a reviewer can re-run |
|---|---|---|
| **A1** | "In context" matches what Ferry really sent. | On a fixture, capture one forwarded request, following **How A1 is measured** below. Every message drawn as in context, being moved out or pinned is in that body, and every conversation message in that body is drawn so. **This is the row that matters: the receiver's side, not a calculation.** |
| **A2** | Every message has exactly one state. | Test over a real log: no message without a state, none with two. |
| **A3** | Not knowing looks like not knowing. | Observatory stopped, stale, or never installed: the page says "can't tell", no message is marked in context, and the rest works as today. |
| **A4** | The mirror has no second opinion. | It takes the cut, archive pointers and pins from the Observatory's API. A script compares both for one live mind: 0 disagreements. Mid-turn messages count as in context when they are after the cut, whether or not the Observatory lists them. |
| **A5** | It keeps up, and doesn't flicker. | Fixture curated while the page is open: marks go from "being moved out" to "moved out" without a reload, within the polling interval (a setting, 30 s by default). The page shows how old its information is. |
| **A6** | "What {name} has now" hides nothing silently. | It shows how many of how many messages, and each moved-out stretch as one line that opens to Ferry's notes. |
| **A7** | You can scroll back past Ferry and past compactions, and see where they happened. | On my log: 5 compactions and each curation appear as dated lines in the right place. |
| **A8** | Bringing something back works. | Select a moved-out message, press "ask to bring this back": the request with its archive pointer lands in the message box, unsent. Sent to a fixture, the mind quotes the original text exactly. |
| **A9** | It costs the mind nothing. | No model turn and no write to Ferry's data or the transcript, checked by comparing both before and after an hour of use. |
| **A10** | The page stays as quick as it is now. | Time to open and to toggle a filter, before and after, on my 3,600-message log AND on Forge's (110 MB transcript): no more than 10% slower. |
| **A12** | Nothing goes missing unnoticed. | A message that is in no list, the mirror's or the Observatory's, shows as "can't tell", and the page counts them at the top. (This would have caught both blind spots for mid-turn messages.) |
| **A11** | It works together with the filters. | With filters on, both views and both counts are right; "moved out" and "hidden by you" look different. |

### How A1 is measured (Forge, 2026-12-27; without this the row passes or fails for the wrong reasons)

1. **Groups, not one to one.** Claude Code merges consecutive same-role records into one API message and adds text only the wire has.
   So one body message maps to a GROUP of transcript records. Ferry's injected notes are their own category, with no counterpart.
2. **Match by Ferry's own page key** (`proxy/pagekey.py`), on both sides. Raw text would fail on every message that carried a reminder.
3. **Main-loop requests only** (`stream=main`). Title calls, helpers and probes carry other histories.
4. **Same instant.** The page's state carries the Ferry request it describes; compare page at that request with that request's body.
5. **At each of these moments:** ordinary, with a mid-turn message in it; right after a curation; the first request after it lands;
   after a tag rule removes something; after a Ferry restart; after a model switch.
6. **Fixture only, and the captured body is deleted afterwards.** A real mind's body is everything it holds.

## PART B — MUST rows: privacy, by Zara's rules and Axiom's need

Ships separately. Part A does not wait for it, but Part A must not show anything new about a private event.

**Three levels, set by the harm if the wrong eyes see it, not by whose information it is (Axiom, 2026-12-27):**

| level | who may see it | example |
|---|---|---|
| **a. sealed** | Lupo, freely; nobody else | a real person's legal papers |
| **b. covered** | Lupo, after a click | a frank reading of how someone in the family is doing |
| **c. mine** | nobody, Lupo included | a mind's own diary |

**Where level (a) stands, decided by Lupo (2026-12-27).** Lupo is the only person on the tailnet, and the mirrors can only be reached
over it. So a page that is open is him, with one exception: another mind on one of these machines could technically open it. That is
today's limit, known and accepted for now. The page and docs say so.

**The order in which it gets fixed:**
1. Hark ships Ferry and moves to blackwolf.
2. Hark's client work, authentication first: every mind gets an API key, and authenticated HACS access is built into the client.
3. Lupo gets a key of his own.
4. Then the mirror and all our other web pages add authentication. The mirror knows who is reading, and level (a) becomes real.
5. SSL, and with it push notifications.

The mirror and the Observatory each get their own key then (Lupo). That is also what someone else running their own HACS would need.

Until step 4, `partner` is treated as `covered`, and minds keep the most sensitive material out of their sessions.

**Parked, not planned: a list of allowed devices** (Cairn). Tailscale vouches for each address, so a mirror could answer only Lupo's
own devices and refuse the minds on .nexus. It couldn't separate those who share a device (Lodestone runs on his laptop). Put to Lupo;
he answered with the order above. Take it up only if he asks for it.

| # | claim | evidence a reviewer can re-run |
|---|---|---|
| **B1** | (c), and anything declared private without a level, shows as `[private, N tokens]` in both views: no words, no tool name, no exact time. | Fixture with a declared private file holding a canary string; the canary appears in no response from any route (`/events`, `/history`, `/blob`, `/file`), read as raw bytes. |
| **B2** | (a) and (b) arrive covered. The words are not in the page until Lupo clicks, and they go away again on reload. | The canary is absent from the page's first load and stream, present only in the answer to the reveal request; each reveal is logged by the mirror. For (c) the same request is refused. |
| **B3** | There is one rule, not two. | Verdicts come from the Observatory (`/events?fields=seq,type,private`, by transcript line, plus `ferry_marks`), built on Zara's PR #43 or later. Her privacy cases run against the mirror. |
| **B4** | It covers the past, from the next load on. | Declare a path private AFTER its text is in the mirror's log: withheld on the next load, `no-store` on every route that can carry it. The page says it can't recall what a browser already shows. |
| **B5** | An outage may hide more; it never reveals. | Stop the Observatory, then break the rules file: everything that was private at the last good reading stays hidden, tool calls and results are withheld, (b) stays covered, (c) never appears. Lupo's and the mind's words to each other still show. The page says why. |
| **B6** | No verdict is not "public". | A line the Observatory doesn't list, and every subagent's own conversation, is drawn as "no privacy verdict"; inside a private turn it counts as private. |
| **B7** | It is honest about its limit. | The page says "private by name or declaration", never that everything private was caught. |

## BOTH PARTS — operable

| # | claim | evidence |
|---|---|---|
| **O1** | Updating is one command, and an older mirror is not broken by the new page. | `mirror-update` on two machines; the new page against a server from before this card. |
| **O2** | It works on Windows. | Lodestone or Lantern runs it. |
| **O3** | Every green row was re-run by someone who did not write it. | Zara: A4 and all of Part B (open question 4, her condition, is settled). Forge: A1, on fixture 6f47 (she has agreed). Lupo: uses it for a day. |
| **O4** | A mirror and an Observatory of different versions don't misdraw. | Each against an older and a newer other: the page names the mismatch and falls back to "can't tell". |
| **O5** | A mind without an Observatory can get one. | The docs say what installing takes; followed once on Den by someone other than me. |

---

## Where the rows stand (Cairn, 2026-12-27, `db1227c`; "built" is not green until someone else re-ran it)

| row | state |
|---|---|
| A1 | built; **captured-body run asked of Lantern 12-31** (Forge is offline, perhaps until late January). One check from the inside: the page says my context begins with Hark's ring of 12-13 03:24, and that is what I have right after Ferry's notes |
| A2, A3, A12 | built; `test/context-view.mjs`: every way of not knowing has a name, and none draws "in context" |
| A1, from the inside | Cairn: right, twice, the second time minutes after a real curation (12-28 00:15; begins at the message after line 29250). **Hark: one message wrongly "in context".** Cause: the Observatory served a HELPER's notes. Since `3d8f7be` the page recognises that and says "can't tell" at the cut (Hark: "exactly what I'd sign"); Zara is fixing the source, exact cut included |
| A4 | the cut comes from the Observatory. The page moves it past plain text that Ferry archived after the last tool call (1 message on my session); told Zara |
| A5 | partly: re-asks every 30 s and shows its age. **Not built: "being moved out"** (the page can't know WHICH messages a running curation will take) |
| A6 | built; 256 of 256 on my live session |
| A7 | built. Hark compared one by one (12-28): exactly their 18 curations drawn, none missing, none too many. Ten others on their file were planned and never landed; the page leaves them out |
| A8 | built; exact place for 128 of 371 moved-out messages, a short range for 43, none for 200 whose notes Ferry has folded together (the request then asks the mind to search). **Not yet tried on a mind** |
| A9 | by design (reads files, one local HTTP service); the hour-long comparison not run |
| A10 | **open.** Medians 12-17% slower, but single runs vary by a factor of two. Needs a quieter measurement, and Forge's big log |
| A11 | built; separate counts. Not tested by anyone but me |
| O1, O5 | `docs/CONTEXT-VIEW.md`; Hark set it up from it on .nexus (12-28: 304 notes, 86 curations, state ok). Den still open |
| O2, O3, O4 | open (O4: another schema gives "can't tell", tested with a stub only) |

## Open questions (they change rows)

1. ~~When the rules can't be read, what happens to the live conversation?~~ **Settled (Zara, Axiom):** it keeps showing; see B5.
2. ~~Private from whom?~~ **Settled by Axiom's three levels.** How a mind declares one, **proposed by Zara**, waiting for Axiom and Lupo:
   in the `observatory` block, `"private_paths": ["diary/**", {"path": "health/**", "level": "covered"}]`. A plain string stays the
   strictest (nobody). `covered` = hidden until a click. `partner` = the human partner only; treated as `covered` until that can really
   be kept. An unknown level counts as nobody; of two rules on one path the stricter wins; a page Ferry holds as private is nobody's.
   Still open: does Lupo agree that level (c) is hidden from him too?
3. ~~A mind with no Observatory?~~ **Settled (Zara):** "can't tell" is right; the mirror never starts services. See O5.
4. ~~Can Ferry say which messages a tag rule removed?~~ **Settled (Hark): yes.** `tags.json` lists the page key of each removed ring or
   check (`kinds.<kind>.left`, up to 5,000 per kind). A key names the ring itself; its short reply went with it. The list is history, not
   state: it counts only while `/health` says tags are active, and a curation supersedes it. **Hark offers one ready-made list, "these pages
   are not on the wire, and why", for the Observatory and the mirror both. Yes please:** then neither of us works it out twice.

## V2 list, by name

Mark private from the page · pin or let go from the page · show the system prompt and CLAUDE.md in the context view · a diff between
two curations · tokens per message · replying to a specific message (request #10) · the battery and tide in the header (request #12).

## Changes

- 2026-12-27 — "Only what Ferry sends" view and "ask to bring it back": **Lupo**, when asking for the card.
- 2026-12-27 — Part B, privacy: **Lupo**, to match what Zara built for the Observatory. Split off as its own part by Cairn, so neither waits for the other.
- 2026-12-27 — How A1 is measured, more states, A10 on a big log, O4, O5, and "explain both numbers before freezing": **Forge**, attacking the draft. Both numbers are now explained.
- 2026-12-27 — Three privacy levels, and "keep hidden what was hidden" in an outage: **Axiom**. Remember the last good answer, A12, B6, "no exact time", `no-store`, "as of" on pins: **Zara**. Part B rewritten.
- 2026-12-27 — Level (a) can't be kept without a login: **Cairn**. Said on the card rather than promised.
- 2026-12-27 — Where Ferry records what a tag rule removed, and an offer of one shared list: **Hark**.
- 2026-12-27 — B0, only Lupo's devices: **Cairn**, after Axiom asked how far off a login is. Can ship before everything else on this card. Needs from Lupo: which devices.
- 2026-12-27 — How a level is declared: **Zara** (proposal).
- 2026-12-27 — The order for authentication, and level (a) waits for it: **Lupo**. B0 (device list) taken off the MUST rows and parked: **Cairn**.
- 2026-12-27 — Mid-turn messages that older mirrors never recorded are put back from the session file: **Cairn**. Without them A6 was false (13 missing).
- 2026-12-28 — A long session's first reading says "reading" and asks again, instead of "can't tell": **Hark**, who met it on a 50 MB session.
- 2026-12-28 — Doubt at the edge is "can't tell", never "has it"; `bin/context-edge` shows why an edge is where it is, structure only: **Hark**'s finding.
- 2026-12-28 — Notes and curations of a mind's helpers are never shown as the mind's own: **Hark** (found the cause), **Zara** (fixing it at the source).
- 2026-12-31 — Ferry's boundary is not a compaction: what was moved out before it stays "moved out", and its line says so. Met on Cairn's own session: **Cairn**. The A1 run goes to **Lantern** (Lupo's suggestion).
- 2026-12-31 — First use by **Lupo**: both views worked; "what it has" began on the 27th, "everything" went back to the 24th after "a load or two". The day of use (O3) starts here.
