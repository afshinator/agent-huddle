/**
 * The stub extension `scripts/capture-pi-rpc.ts` loads: returns one `room-mention-reminder` custom message
 * from `agent_before_settle`, once. It exists so a recorded fixture carries the same `customType` the room
 * guard produces, which is the boundary `#168` keys on.
 */
export default function probe(pi: {
  on(event: string, handler: (event: unknown) => unknown): void;
}): void {
  let fired = false;
  pi.on("agent_before_settle", (event) => {
    if (fired) return undefined;
    fired = true;
    const boundary = event as { entries?: unknown[] };
    return {
      entries: [
        ...(Array.isArray(boundary.entries) ? boundary.entries : []),
        { type: "custom_message", customType: "room-mention-reminder", content: "PROBE-REMINDER", display: false },
      ],
      continue: true,
    };
  });
}
