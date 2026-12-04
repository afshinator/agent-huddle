/**
 * Terminal echo for the pane the room runs in (#108).
 *
 * With a separate input pane, the room pane is output only: the human types elsewhere. Echo is a property
 * of the terminal, not of this process, so it has to be turned off and — this is the part that matters —
 * turned back on. A terminal left with echo off does not echo the next command anybody types in that pane,
 * and nothing on screen says why.
 *
 * The decision to ask for it is the caller's (a TTY in a herdr pane); this module only guarantees that
 * asking is reversible and idempotent.
 */
export function silenceEcho(run: (args: string[]) => void): () => void {
  let restored = false;
  run(["-echo"]);
  return () => {
    if (restored) return;
    restored = true;
    run(["echo"]);
  };
}
