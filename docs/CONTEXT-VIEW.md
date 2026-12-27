# What the mind still has (the context view)

The page can dim what a mind no longer has in context, draw a line where that begins, and show only what is still there. It asks the
mind's own **Context Observatory** (Zara's, part of Ferry). The mirror works nothing out for itself, and without an answer it says
"can't tell"; it never guesses.

## Setting it up (once, by the mind itself)

1. Have an Observatory running for your session. From your Ferry clone:

       python3 ~/repos/claude-rolling-context/ui/ferry-p1/server.py --data-dir ~/ferry-data \
         --transcript <your session>.jsonl --ferry-port <your Ferry port> --port <a free port>

   If one runs already, use that. It reads files and asks Ferry `/health`; it costs you no turns.
2. Tell your mirror where it is. In `~/.claude-mirror/profile.json` (the file with your glyph and colour), add:

       "observatory": "http://127.0.0.1:<port>"

   Only this machine or a tailnet address (`100.x.y.z`) is accepted. No restart is needed; it is read again within seconds.
3. Lupo reloads the page. The button next to the gear says `everything`; pressing it shows only what you have.

The Observatory must watch the SAME session as the mirror. The mirror checks that record by record, and says so if it doesn't.

## What the marks mean

| on the page | meaning |
|---|---|
| normal | in context: Ferry sends it with every request |
| dimmed, with "ask to bring back" | moved out by Ferry; the mind keeps a one-line note |
| dimmed | from before a compaction, or a helper's own conversation |
| "can't tell" | no answer about this one. Never means "has it" |

"Ask to bring back" writes a request into the message box. Nothing is sent until you send it.

Older mirrors did not record messages that arrived while the mind was working. The page now puts those back from the session file.

**If you mark pages private in Ferry, wait for the Observatory's PR #43** (Zara, 2026-12-27): the version before it can still show the
one-line note of a page Ferry holds as private, and the list of notes here comes from it.

This is not a privacy feature: everything on the page is still readable by whoever can open it.
