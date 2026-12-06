# How the pi harness renders its input and its display

Reference for the room's input strip. Everything here was read from the installed harness, not from its
marketing: `pi-coding-agent` **1.5.2** with `@earendil-works/pi-tui` **1.5.2**.

Paths below are relative to two roots, so no absolute path has to be repeated:

```
PI  = /Users/afshin/.nvm/versions/node/v24.19.0/lib/node_modules/@earendil-works/pi-coding-agent
TUI = $PI/node_modules/@earendil-works/pi-tui/dist
```

Package line numbers move on upgrade, so each claim names the file and the symbol to search, and the last
section lists the commands that re-derive the whole document. The last section before it is the comparison, and
one item there says the strip's paste probe measured a terminal that was never asked.

The harness is one process that owns the whole terminal: it reads raw stdin, draws its own UI, and writes
differentially. That is why it can do things this repo's pane relay cannot — and the list is short enough to
read in one go.

## 1. Two regions, one focus

The interactive layout is a single column, built in `$PI/dist/modes/interactive/interactive-mode.js` where
`createChatViewport` is called:

```
transcript        (chatContainer: prompts, replies, tool calls, errors)
pending messages  (queued steering / follow-up lines, plus a dequeue hint)
status            (transient notices, and the working indicator when it cannot embed elsewhere)
widgets above     (extension widgets)
editor            (bordered, multi-line, the only text input)
widgets below
footer            (cwd, session, model, context usage, spend)
```

`tuiMode` (`$PI/docs/settings.md`) picks one of two renderings of the same tree, switched on
`renderer.mode`:

- **fullscreen**, the default: the editor, status and footer are pinned, and the transcript lives in a bounded
  `ScrollView` (`transcriptScrollView`) with a scrollbar, mouse wheel, page keys, `ctrl+shift+f` search and
  copy-on-select.
- **regular**: `$PI/docs/usage.md` says the terminal's own scrollback holds the transcript. The renderer
  (`$TUI/tui.js`, class `TUI`, headed "differential rendering") diffs each frame against the previous one
  instead of clearing the screen.

Focus has a single owner, and it is not a mode. The TUI keeps one `focusedComponent` (`setFocus`,
`getFocusedComponent` in `$TUI/tui.js`), and at boot the harness calls `this.ui.setFocus(this.editor)`. Nothing
else ever takes typing. A dialog or overlay records `preFocus` and restores it when it closes, so the cursor
returns to the editor without a keypress. The transcript is never focusable: it is output, and in regular mode
the terminal handles scrolling.

That is the structural answer to "hit escape and get focus back": in the harness, focus never left. The strip in
this repo is a separate pty, so "focus back" is a real problem there (the focus walk in D57), and it does not
exist in pi.

## 2. The cursor

The harness runs raw mode (`ProcessTerminal.start` in `$TUI/terminal.js`; restored in `stop` and in
`restoreOnExit`), so the kernel neither echoes keystrokes nor draws a cursor over the text. The program paints
both.

Two mechanisms, in `$TUI/tui.js`:

- `CURSOR_MARKER` (`"\x1b_pi:c\x07"`) is a zero-width sentinel the focused component emits immediately before
  its visual cursor cell. `extractCursorPosition` finds it in the bottom `terminal.rows` lines, strips it, and
  moves the **hardware** cursor there. That is what puts an input-method candidate window in the right place.
- `renderFakeCursor()` paints a reverse-video cell as the fallback. `resolveFakeCursors` drops it when the
  hardware cursor is shown, and keeps it for a component that does not have focus.

The editor emits the marker only when `this.focused` (`$TUI/components/editor.js`, `render`, `emitCursorMarker`),
and appends a highlighted space when the cursor sits past the last character. A container wrapping an `Editor`
must propagate `focused`, or the marker is absent and IME candidates land elsewhere (`$PI/docs/tui.md`).

The strip in this repo does neither: it addresses its last painted row with an absolute cursor move and lets the
terminal's own cursor rest there. That is correct because the paint is bottom-anchored, not because anything
tracks the cursor.

## 3. Editing keys

From `$PI/docs/keybindings.md` (action ids) and `$TUI/components/editor.js` (`handleInput`):

| Key | Effect |
|---|---|
| `enter` | submit (`tui.input.submit`) |
| `shift+enter`, `ctrl+j` | newline (`tui.input.newLine`); a literal `\n` read is also a newline |
| `\` then `enter` | newline — the workaround for terminals that cannot report shift+enter |
| `alt+enter` | queue a follow-up (`app.message.followUp`); `alt+up` restores the queue to the editor |
| `up` / `down` | move within the text, then browse history at the first / last visual line |
| `ctrl+a`/`home`, `ctrl+e`/`end`, `alt+b`/`alt+f`, `alt+left`/`alt+right` | line and word motion |
| `backspace`, `delete`, `ctrl+w`, `alt+d`, `ctrl+u`, `ctrl+k` | deletes; backspace is grapheme-aware, the word and line deletes feed one kill ring |
| `ctrl+y`, `alt+y` | yank the last deleted text, cycle the ring |
| `ctrl+-` (`ctrl+z` on Windows) | undo; a snapshot is pushed before each edit |
| `ctrl+g` | open the buffer in `$VISUAL` / `$EDITOR` / `nano` |
| `ctrl+c` | clear the editor; a second press within 500 ms exits (`handleCtrlC`) |
| `ctrl+d` | exit, only when the editor is empty |

Enter submits and shift+enter adds a line — the same choice the strip settled on (D56, after the `Ctrl-V`
version was rejected). The difference is that pi can *see* shift+enter: it negotiates the Kitty keyboard
protocol (`\x1b[>7u` built from `DESIRED_KITTY_KEYBOARD_PROTOCOL_FLAGS`, `$TUI/terminal.js`), falls back to
`modifyOtherKeys` (`\x1b[>4;2m`), and finally to a native Shift check on Apple Terminal and Windows. The strip
reads a byte stream with none of that negotiated, so it cannot bind a composed newline at all.

A lone `ESC` reaches the editor as Escape only after a reassembly timeout: `resolveEscapeTimeoutMs` in
`$TUI/terminal.js`, 10 ms locally and 100 ms over SSH, with `PI_TUI_ESC_TIMEOUT` to override. The reason is that
a terminal's Alt+key is literally ESC followed by a byte, and the window is what separates the two.

## 4. Paste

This is the part that matters most, because the strip's design rests on *reading* a paste rather than on the
terminal announcing one.

**The harness turns bracketed paste on.** `ProcessTerminal.start` writes `\x1b[?2004h`; `stop` and
`restoreOnExit` write `\x1b[?2004l`. With the mode on, a compliant terminal wraps a paste in
`\x1b[200~ … \x1b[201~`, and `$TUI/stdin-buffer.js` accumulates between the markers until the closing one
arrives, so a paste split over several reads is still one paste.

On arrival, `Editor.handlePaste` in `$TUI/components/editor.js`:

- decodes CSI-u control bytes that some multiplexers re-encode inside a paste, normalizes line endings, expands
  tabs;
- drops control characters except newlines;
- inserts a space before a pasted path that would otherwise glue to a word;
- **if the paste is more than 10 lines or more than 1000 characters**, stores it in `this.pastes` and inserts an
  atomic marker — `[paste #1 +123 lines]`, or `[paste #1 1234 chars]` for a long single line; otherwise inserts
  the text unchanged.

The marker is a first-class unit of the buffer. `segmentWithMarkers` makes cursor motion, wrapping and deletion
treat it as one grapheme; `backspace` on it deletes the whole paste and renumbers the markers after it;
`submitValue` calls `expandPasteMarkers`, so the model receives the text and never the marker. A large paste is
one row on screen and one message on submit.

`ctrl+v` (`app.clipboard.pasteImage` → `handleClipboardPaste`) is a separate path: clipboard file paths first,
then an image saved to a temp file, then plain text; each is inserted at the cursor with a space added either
side when the neighbours are not whitespace.

**The consequence for this repo.** `docs/runs/2026-12-05-paste-probe.md` concluded that the development
terminal sends no bracketed-paste markers. The probe pasted into `cat -v`, which never writes `\x1b[?2004h`, so
the terminal was never asked to wrap. Bracketed paste is not a terminal feature that is on by default; it is a
mode the reading program turns on, and `rg -n '2004' src/` here finds nothing, so the strip's reader never asks
for it. D56's "the read boundary is what says paste" is therefore a workaround for the strip's own omission
rather than for the terminal, and it is the weaker signal: a paste a terminal delivers line by line looks like
typing, and a fast typist whose two lines land in one read looks like a paste.

## 5. Escape, and what "cut the agent off" actually does

`app.interrupt` is Escape. It reaches the application only when no autocomplete menu is open: with a menu
showing, `CustomEditor.handleInput` lets the base editor consume the key and the menu closes instead
(`tui.select.cancel`). Otherwise the handler is `defaultEditor.onEscape` in
`$PI/dist/modes/interactive/interactive-mode.js`, and it branches on state in this order:

1. **a turn is streaming** — `restoreQueuedMessagesToEditor({ abort: true })`, then `session.abort()`;
2. **a bash command is running** — `session.abortBash()`;
3. **bash mode** (a `!` prefix) — clear the editor and leave the mode;
4. **the editor is empty** — a second Escape within 500 ms opens `/tree` or `/fork`, per the
   `doubleEscapeAction` setting; otherwise nothing.

Escape does **not** clear what you typed. Abort restores every queued steering and follow-up message into the
editor, prepended to what is already there (`restoreQueuedMessagesToEditor`), so a cancelled turn leaves the
words you had queued where you can edit and resend them. The transcript keeps the partial answer: the streaming
message is finalized with `stopReason: "aborted"` and rendered as `Operation aborted`, or `Aborted after N retry
attempts`, and every tool call still pending is updated with that same error text (the `message_end` branch).
A retry countdown says `escape to cancel` in its own indicator (`RetryStatusIndicator` in
`$PI/dist/modes/interactive/components/status-indicator.js`).

While a turn runs, the working indicator sits **inside the editor's top border** with the hint
`Working (escape to interrupt)` (`activeStatusIndicator.setMessage`, drawn by `CustomEditor.renderTopBorder`), and
falls back to a status row when the border cannot fit it. The interrupt affordance is therefore on the input
surface, next to the finger, not in the transcript.

The strip has no equivalent: `src/input-buffer.ts` swallows ESC and any CSI/SS3 sequence in `one` and its
`escape` state, so Escape does nothing in the room, and no key cuts an agent off.

## 6. What is queued, and where it shows

Two distinct queues, both visible as bounded rows from `updatePendingMessagesDisplay` in
`$PI/dist/modes/interactive/interactive-mode.js`:

- `Steering: <text>` — sent with `enter` while streaming; `$PI/docs/usage.md` says it waits for the current
  response and its tool calls, then guides the next response.
- `Follow-up: <text>` — sent with `alt+enter`; runs after the current task finishes.
- `↳ <key> to edit all queued messages` — one dim line, after which `alt+up` restores them all into the editor.

Each row is a single truncated line (`new TruncatedText(text, 1, 0)`), so the queue costs at most its own length
and disappears when it empties. Nothing is queued invisibly, and the human is told which key gets the text back.

The room's strip does the reverse by design (D53, D57): the coordinator writes one note to a status file and the
strip tails it. Same information, one process boundary further away, and it is prose in a pane rather than a row
above the input.

## 7. The editor's own geometry

`Editor.render` (`$TUI/components/editor.js`) is the only place a height is chosen, and the numbers are worth
knowing before comparing it with the strip's whole-pane paint:

- `maxVisibleLines = Math.max(5, Math.floor(terminalRows * 0.3))` — the editor grows to three tenths of the
  terminal and then scrolls, following the cursor through `scrollOffset`.
- The rules above and below are `renderTopBorder` / `renderBottomBorder`. When lines are hidden, the rule
  carries a count — ` ↑ N more ` above, ` ↓ N more ` below (`createScrollBorder`), shrinking to a spinner or an
  ellipsis when the width cannot hold the label.
- An open autocomplete list is appended **below** the text inside the same component, so a menu adds rows
  rather than covering anything.
- Width is measured with `visibleWidth` and grapheme segmentation, so wide characters, emoji and combining marks
  do not break the paint.

So a pasted 300-line block is one row; a typed ten-line message is capped at 30% of the terminal behind a scroll
counter; and the input never takes more than a third of the screen from the transcript. The strip instead owns
its whole pane and shows the tail of its buffer behind a `… N earlier line(s)` head (D57) — the same idea with a
fixed budget rather than a proportional one.

## 8. Deltas that matter for the room

Ordered by what a human would feel first.

1. **Paste is announced, and the room cannot hear it.** Enabling `\x1b[?2004h` in the strip's reader would make
   the terminal wrap every paste, which is strictly better than D56's read-boundary heuristic: it is exact, it
   survives a paste delivered in pieces, and it frees the reader from guessing. The probe that ruled it out
   tested a program that never enabled the mode.
2. **Escape does nothing.** The reader discards ESC and every sequence after it, so there is no "stop this" key.
   Any cut-off affordance has to reach the coordinator, which means a second shape on the wire alongside the
   lines the strip already sends.
3. **No local editing.** Append and backspace only: no cursor motion, no history, no kill ring, no undo. Raw
   mode bought the paste fix and spent readline's editing, which D56 records as a deliberate payment.
4. **The queue is not above the input.** A note arrives through a status file polled every 500 ms
   (`src/input-strip.ts`, `main`), so it is state rather than a keystroke response, and it is one line of prose
   rather than a list.
5. **Geometry is fixed.** The strip fits the pane it was given and paints bottom-anchored; the harness
   proportions its editor to the terminal. The harness can shrink the editor because it owns the frame; the
   strip cannot, because herdr owns the split.
6. **No clipboard types.** No file paths, no images, no `ctrl+v`: the strip's input is text only.

## How to re-derive this

```
PI=/Users/afshin/.nvm/versions/node/v24.19.0/lib/node_modules/@earendil-works/pi-coding-agent
TUI=$PI/node_modules/@earendil-works/pi-tui/dist

rg -n 'createChatViewport|pendingMessagesContainer|setFocus'          $PI/dist/modes/interactive/interactive-mode.js
rg -n '2004h|2004l'                                                   $TUI/terminal.js
rg -n 'emit\("paste"'                                                 $TUI/stdin-buffer.js
rg -n 'handlePaste|PASTE_MARKER|maxVisibleLines|CURSOR_MARKER'        $TUI/components/editor.js
rg -n 'onEscape|restoreQueuedMessagesToEditor|defaultWorkingMessage'  $PI/dist/modes/interactive/interactive-mode.js
rg -n 'resolveEscapeTimeoutMs|KITTY_KEYBOARD_PROTOCOL'                $TUI/terminal.js
rg -n '2004' src/                                                     # empty: the strip never enables the mode
```

The prose that agrees with the code: `$PI/docs/tui.md` (focus, the cursor marker, containers must propagate
`focused`), `$PI/docs/keybindings.md` (every action id and default), `$PI/docs/usage.md` (Enter steers,
Alt+Enter follows up, Escape stops, fullscreen versus regular).
