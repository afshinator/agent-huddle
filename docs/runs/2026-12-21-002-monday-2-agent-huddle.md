# Chat-room review — `dev-room-5` run `002-monday-2-agent-huddle`

Dated: 2026-12-21. Room booted at `b5791cc` (run worktree snapshot); room run dir
`/Users/afshin/Documents/dev/agent-huddle/_run/002-monday-2-agent-huddle`, closed by the human after all
worked tickets landed. Reviewed read-only after the room closed.

The room worked #179, #178, #176, #177 in that order and landed and closed all of them on `main`:
`d66b443` (#179), `73391ac` + `8e646f3` (#178), `dd8b177` (#176), `5f12cce` (#177). It did not touch
`rooms/templates/dev-room-5` (the diff from the boot commit is empty for that path); #177 added the quoted-evidence
prompt line to the `dev-room-4` prompts and pinned it.

## Findings

| Finding | Class | Ticket |
| --- | --- | --- |
| Pipe rule narrowed: live validation passes; the gate-pipe hole into `rg`/`tee` remains | validation of #175, hole on #175's edge | #175; hole #181 |
| A no-text settle timeout still halts the room silently with no stop line | repeat of #176, reproduced live while the room worked it | #176 (fixed in-run at `dd8b177`) |
| A handle in quoted evidence still dispatches | repeat of #177, reproduced live while the room worked it | #177 (fixed in-run at `5f12cce`) |
| Pre-reminder reply and continuation stored in the same room message | #168 recurrence before the client fix could boot | #168 (fixed on `main` at `374f8d8`) |
| D68 echo rule drops a repeated prompt-mandated `design holds` verdict, so the lead waits on the human | new | #182 |
| Room-guard reminder fires on closing reports: bare peer name inside a code span; status report after a peer verdict | new | #183 |
| dev2 verdict shape carries no handle, so the guard reminds every verdict | new from this room | #180 |
| Empty reviewer replies still drop a hand-off | recurrence of #170 | #170 |
| Launcher moved-worktree warning after a merged room; dev3's premature design holds; no-HERDR_PANE_ID split | unchanged from monday1 | #169, #172, #173 |

## Landed tickets and gate

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle && git log --oneline -n 8 5f12cce
output:
5f12cce fix(guard): remind on quoted peer handles and report doubled @@ mentions (#177)
b77cf32 Merge remote-tracking branch 'origin/main' into run/002-monday-2-agent-huddle
dd8b177 fix(turn-loop): retry a no-text settle timeout once and announce the stop (#176)
374f8d8 fix(client): reset the continuation boundary where pi actually emits it (#168)
8e646f3 fix(guard): prefer the assertion detail line over bun's (fail) name in the notice (#178)
73391ac fix(guard): clarify failed bash results and keep notice tails (#178)
d66b443 test(room-guard): pin AH_AGENT_HANDLE in settle tests and guard ambient handle (#179)
b5791cc feat(rooms): dev-room-5 dev1 on DeepSeek V4.1 Flash Fast
```

Gate on the final `origin/main` in a clean detached worktree:

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle && git worktree add --detach _run/_verify-main origin/main >/dev/null 2>&1 && ln -s ../../node_modules _run/_verify-main/node_modules && (cd _run/_verify-main && bun run check 2>&1 | rg "^\s*[0-9]+ (pass|skip|fail)$"); git worktree remove --force _run/_verify-main
output:
 985 pass
 3 skip
 0 fail
```

The room left the final tree clean; each closing report carried the mutation it ran. The room's review loop
worked this time: #179 (the reviewer's gate was red only in its seat) was the first ticket fixed, and every
later verdict from `dev3` ran `bun run check` green in its own seat.

## #175 pipe rule: live validation

Guard refusals by agent and rule, monday1 and monday2, from telemetry:

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run && bun -e '
const fs=require("fs");
for (const run of ["001-monday1","002-monday-2-agent-huddle"]) {
  const r=fs.readFileSync(run+"/telemetry.jsonl","utf8").trim().split("\n").map(JSON.parse).filter(x=>x.kind==="log"&&x.level==="error");
  const by={}; const rules={};
  for (const x of r) { const e=x.attributes?.error??""; const a=x.attributes?.agentId??"?"; if (!e.startsWith("Operator tool rule") && !e.startsWith("Bash is closed")) continue; by[a]=(by[a]||0)+1; const rule=e.startsWith("Bash is closed")?"closed":e.split(":")[1].split(";")[0].trim(); rules[rule]=(rules[rule]||0)+1; }
  console.log(run, JSON.stringify(by), JSON.stringify(rules));
}'
output:
001-monday1 {"dev1":15,"dev2":13} {"use `rg`, not `grep -r`":2,"limit command output with the command's own flags (`git log -n N`), never `| head`/`| tail`":22,"use the `read` tool for file contents and slices, not `cat`, `head`, `tail` or `sed -n`":3,"use `fd`, not `find`":1}
002-monday-2-agent-huddle {"dev1":5,"dev2":4} {"use the `read` tool for file contents and slices, not `cat`, `head`, `tail` or `sed -n`":3,"a pipeline reports its last step's status":4,"closed":2}
```

What the guard refused in the dev-room-5 run, with the command that triggered it:

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run/002-monday-2-agent-huddle && bun -e 'const fs=require("fs"); for (const a of ["dev1","dev2"]) { const f="agents/"+a+"/sessions/"+fs.readdirSync("agents/"+a+"/sessions")[0]; const calls={}; for (const l of fs.readFileSync(f,"utf8").trim().split("\n").map(JSON.parse)) { const m=l.message; if (m?.role==="assistant") for (const c of m.content??[]) if (c.type==="toolCall") calls[c.id]=c.arguments; if (m?.role==="toolResult" && m.toolName==="bash") { const txt=(m.content??[]).map(x=>x.text??"").join(""); if (/^(Operator tool rule|Bash is closed)/.test(txt)) console.log(a, l.timestamp.slice(11,19), txt.split(";")[0].slice(0,54), "|", String(calls[m.toolCallId]?.command).replace(/\s+/g," ").slice(0,90)); } } }'
output:
dev1 22:09:12 Operator tool rule: use the `read` tool for file conte | ls; echo ---; fd . scripts -t f | head -50; echo ---; cat package.json
dev1 22:09:16 Operator tool rule: a pipeline reports its last step's | bun test test/room-guard.test.ts 2>&1 | tail -5; echo "=== dev3 env ==="; AH_AGENT_ID=dev3
dev1 22:13:08 Operator tool rule: a pipeline reports its last step's | git remote -v; git branch -a --no-color | head -20; git symbolic-ref refs/remotes/origin/H
dev1 22:15:07 Operator tool rule: use the `read` tool for file conte | sed -n '110,130p' docs/runs/2026-12-21-001-monday1.md
dev1 23:16:06 Operator tool rule: use the `read` tool for file conte | cat rooms/templates/dev-room-5/template.yaml; echo ---; cat rooms/templates/dev-room-4/tem
dev2 22:17:46 Operator tool rule: a pipeline reports its last step's | mdfind -name "pi-coding-agent" 2>/dev/null | head -5; ls ~/.pi 2>/dev/null
dev2 22:18:05 Operator tool rule: a pipeline reports its last step's | rg -n "tool_result|toolResult" /Users/afshin/.nvm/versions/node/v24.19.0/lib/node_modules/
dev2 22:18:16 Bash is closed for the rest of this turn: the operator | rg -n "tool_result" /Users/afshin/.nvm/versions/node/v24.19.0/lib/node_modules/@earendil-w
dev2 22:18:55 Bash is closed for the rest of this turn: the operator | rg -n "function segments|const segments|function head|const head" src/room-guard.ts
```

The narrowing works: read-only pipes pass (`fd … | head`, `rg … | head`), gate pipes are refused only
without `set -o pipefail`, unknown producers (`git branch`, `mdfind`, `sort`/`uniq` chain) fail closed, and
`dev2` recovered from the closed-bash escalation using the `grep` and `read` tools, then gave its verdict.

But the hole #181 was filed for is confirmed live: after the refused gate pipe, `dev1` re-ran the same gate
piped through `rg`, which the guard allows and which reports `rg`'s exit status:

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run/002-monday-2-agent-huddle && bun -e '
const fs=require("fs");
const f="agents/dev1/sessions/"+fs.readdirSync("agents/dev1/sessions")[0];
const calls={};
for (const l of fs.readFileSync(f,"utf8").trim().split("\n").map(JSON.parse)) {
  const m=l.message;
  if (m?.role==="assistant") for (const c of m.content??[]) if (c.type==="toolCall") calls[c.id]=c.arguments?.command??"";
  if (m?.role==="toolResult" && m.toolName==="bash" && l.timestamp<"2026-12-21T22:09:25" && String(calls[m.toolCallId]).includes("bun test")) {
    console.log(l.timestamp.slice(11,19), "isError="+m.isError, "|", String(calls[m.toolCallId]).replace(/\s+/g," ").slice(0,80), "|", (m.content??[]).map(c=>c.text??"").join("").replace(/\s+/g," ").slice(0,60));
  }
}'
output:
22:09:16 isError=true | bun test test/room-guard.test.ts 2>&1 | tail -5; echo "=== dev3 env ==="; AH_AGE | Operator tool rule: a pipeline reports its last step's statu
22:09:19 isError=false | bun test test/room-guard.test.ts 2>&1 | rg -o "[0-9]+ (pass|fail)$"; AH_AGENT_ID | 41 pass 0 fail 40 pass 1 fail 
```

## #176 settle-timeout halt reproduced live

The same silent stop from monday1 happened in this run: `dev1`'s turn went silent after its last tool call,
timed out with nothing streamed, and the room stopped with no stop line; the next line is the human
resuming it later.

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run/002-monday-2-agent-huddle && rg -N "^\d\d:\d\d:\d\d \[(room|supervisor)\]" room.log | rg "settle timeout|@all continue"
output:
14:58:05 [room] · agent dev1: settle timeout after 15m
15:13:49 [supervisor] @all continue
```

The room then fixed #176 (`dd8b177`) correctly; the fix was not loaded in the room that was already
running. A fresh room is still what validates it.

## #177 quoted-handle dispatch reproduced live

Before `5f12cce` reached the running room's coordinator, quoted handles still routed. During #177's own
design review, `dev1`'s message to `dev3` queued `dev2` because the design-review text quoted `@dev2` inside
code spans:

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run/002-monday-2-agent-huddle && bun -e 'const fs=require("fs"); const t=fs.readFileSync("telemetry.jsonl","utf8").trim().split("\n").map(JSON.parse).filter(x=>x.kind==="log"&&x.attributes?.targets!==undefined); for (const x of t) { const a=x.attributes; if (a.selfMention) console.log(x.timestamp.slice(11,19), "from", a.from, "targets", JSON.stringify(a.targets), "queued", JSON.stringify(a.queued)); }'; bun -e 'const fs=require("fs"); const m=fs.readFileSync("messages.jsonl","utf8").trim().split("\n").map(JSON.parse).find(x=>x.ts?.slice(11,19)==="23:17:55"); for (const mm of m.text.matchAll(/.{0,40}@dev2.{0,30}/g)) console.log(JSON.stringify(mm[0]));'
output:
23:16:36 from dev1 targets ["dev2","dev1"] queued ["dev2"]
23:17:45 from dev2 targets ["dev1","dev2"] queued ["dev1"]
23:17:55 from dev1 targets ["dev3","dev1","dev2"] queued ["dev3","dev2"]
23:21:24 from dev1 targets ["dev3","dev1"] queued ["dev3"]
23:23:14 from dev1 targets ["dev1"] queued []
"elf=dev3, reply addressed `@dev1` with `@dev2` only in fenced/inline/quoted"
"efined`, `before_agent_start` re-arms; `@dev2` in prose and prose+quoted → "
```

`dev2` was woken by the quoted handle inside a message addressed to `dev3`, answered "Already held from my
side…", got a reminder for its handle-less reply, and the room stored the pre-reminder and continuation
joined. Again the fix landed at the end of the run and was not in the booted coordinator.

## #168 doubled continuations in this run

The room booted before `374f8d8` was merged (`b77cf32`, during #176's landing), so every reminder in the run
produced the pre-fix joined message: every reminder on `dev1` and `dev2` has a matching doubled message,
each exactly `pre-reminder + "\n" + continuation`.

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run/002-monday-2-agent-huddle && bun -e '
const fs=require("fs");
const room=fs.readFileSync("messages.jsonl","utf8").trim().split("\n").map(JSON.parse);
for (const a of ["dev1","dev2","dev3"]) {
  const f="agents/"+a+"/sessions/"+fs.readdirSync("agents/"+a+"/sessions")[0];
  const lines=fs.readFileSync(f,"utf8").trim().split("\n").map(JSON.parse);
  const replies=[], rem=[];
  for (const l of lines) { if (l.message?.role==="assistant") { const t=(l.message.content??[]).filter(c=>c.type==="text").map(c=>c.text).join(""); if (t) replies.push({ts:l.timestamp,text:t}); } if (l.type==="custom_message"&&l.customType==="room-mention-reminder") rem.push(l.timestamp.slice(11,19)); }
  let n=0;
  for (const m of room.filter(m=>m.from===a)) { const A=replies.filter(r=>m.text.startsWith(r.text)).pop(); const B=A?replies.filter(r=>r.ts>A.ts&&m.text.endsWith(r.text)).shift():null; if (A&&B&&m.text===A.text+"\n"+B.text) n++; }
  console.log(a, "doubled="+n, "reminders="+rem.length, rem.join(" "));
}'
output:
dev1 doubled=4 reminders=4 22:13:56 22:37:11 23:15:47 23:23:10
dev2 doubled=4 reminders=4 22:10:31 22:10:43 22:10:54 23:18:02
dev3 doubled=0 reminders=0 
```

## New: D68 echo rule silences a repeated `design holds` verdict (#182)

`dev3` answered successive revised designs with the prompt-mandated text `@dev1 design holds`; the repeated
replies were treated as echoes of its own last reply, its mentions were not dispatched, and `dev1`
waited until the human prompted the seats:

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run/002-monday-2-agent-huddle && rg -N "^14:2[3-9]:" room.log | rg "\[(dev[0-9]|room|supervisor)\]" | rg "design holds|repeated|hello|did you see|Yes\. I saw" | cut -c1-120
output:
14:23:52 [dev3] @dev1 design holds
14:24:31 [dev2] @dev1 design holds — checked the marker rule against the real tail I captured (`_run/probe178/realfail.o
14:24:56 [dev3] @dev1 design holds
14:24:56 [room] · @dev3 repeated its previous reply — its mentions were not dispatched
14:25:04 [dev1] @dev3 #178 final design adds only the dev2-agreed hoist rule to the design you held: on a bash error wit
14:25:22 [dev3] @dev1 design holds
14:25:22 [room] · @dev3 repeated its previous reply — its mentions were not dispatched
14:28:40 [supervisor] @dev1 hello?
14:29:09 [supervisor] @dev3 did you see dev1's last reponse to you
14:29:18 [dev3] Yes. I saw it and sent `design holds`.
```

Filed as #182.

## New: room-guard reminders fire on closing reports (#183)

Every reminder on `dev1` fired on its `Ticket #N landed and closed.` closing report: some as `named dev2
bare` because the report's inline code held `AH_ROOM_HANDLES=dev1,dev2,dev3`, others as `carried none`
because `replyNote` treated the status report as an answer to `dev3`'s verdict. In monday1 `dev1` had no
reminders because its closing reports happened to include outbound handles. Filed as #183.

## Empty reviewer turns (#170 recurrence)

`dev3` produced empty turns, logged as `no report from @dev3: the turn was empty`; the chain kept
moving because other handoffs were queued, so this run did not halt on them, but the turns were still
wasted:

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run/002-monday-2-agent-huddle && rg -N "^\d\d:\d\d:\d\d \[room\]" room.log | rg "no report from"
output:
14:09:45 [room] · no report from @dev3: the turn was empty
15:14:02 [room] · no report from @dev3: the turn was empty
```

## Human intervention and cost

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run && bun -e 'const fs=require("fs"); for (const run of ["001-monday1","002-monday-2-agent-huddle"]) { const ms=fs.readFileSync(run+"/messages.jsonl","utf8").trim().split("\n").map(JSON.parse); const u=ms.filter(m=>m.kind==="user"); console.log(run, "user lines", u.length, "| first", ms[0].ts.slice(11,19), "last", ms[ms.length-1].ts.slice(11,19)); }'
output:
001-monday1 user lines 16 | first 18:39:50 last 20:46:42
002-monday-2-agent-huddle user lines 6 | first 22:09:09 last 23:48:36
```

Of the dev-room-5 run's user lines, the first is the task and the last are the list/DONE prompts; the
interventions were the lines to unblock the suppressed `design holds` verdict and the `@all continue` after
the silent timeout. Token usage per seat, from each run's `summary.json`:

```evidence
revision: 5f12cce
observed: 2026-12-21
command: cd ~/Documents/dev/agent-huddle/_run && cat 002-monday-2-agent-huddle/summary.json | tr -d '\n ' && echo && cat 001-monday1/summary.json | tr -d '\n ' && echo
output:
[{"agentId":"dev1","handle":"@dev1","tokens":32455052,"cost":0,"toolCalls":206},{"agentId":"dev2","handle":"@dev2","tokens":2674322,"cost":0,"toolCalls":64},{"agentId":"dev3","handle":"@dev3","tokens":5316004,"cost":0.1148141169,"toolCalls":95}]
[{"agentId":"dev1","handle":"@dev1","tokens":47744021,"cost":0,"toolCalls":238},{"agentId":"dev2","handle":"@dev2","tokens":14402760,"cost":0.63938222,"toolCalls":95},{"agentId":"dev3","handle":"@dev3","tokens":16151796,"cost":0.34470102150000004,"toolCalls":191}]
```

The dev-room-5 model switches cut tokens on every seat and the room landed every ticket it worked, where
monday1 left its last ticket at design. `dev2` on `z-ai/glm-5.3-flashx` still found real defects (#179's
vacuous test part, #178's real-bun output shape) and held or rejected designs after reproducing; its
reported `cost` field is not a claim that the model is free.

## What the room got right

- Every worked ticket landed with tests, mutation checks, and the final `bun run check` green.
- The reviewer's gate was green in its own seat after #179 landed first, so the monday1 "did not reproduce"
  override did not recur.
- The room kept `rooms/templates/dev-room-5` frozen and added the #177 prompt line only to
  `dev-room-4`.
- The narrowed pipe rule cut refusals by rule and the escalation let a seat recover with the other tools.

## Process findings

- The human still had to intervene for a dropped hand-off (echo suppression) and a silent timeout halt;
  they are filed (#182, #176-already fixed in-run), and the fresh-room validation of the boot-time
  fixes (#168, #176, #177) is still pending.
- `dev2`'s handle-less verdict shape costs a continuation per verdict until #180 is fixed, and the guard's
  reminder over-fires on closing reports (#183).
