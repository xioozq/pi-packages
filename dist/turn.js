import { randomUUID } from "node:crypto";
/** `aborted` is the user's interrupt; `completed` and `error` end the turn normally. */
export function hookEventNameFor(outcome) {
    return outcome === "aborted" ? "Interrupt" : "Stop";
}
/**
 * One Codex turn equals one pi agent run (`agent_start` → `agent_settled`). A tool call outside a
 * run (for example from codemode or a command) starts a turn on demand.
 */
export class TurnTracker {
    current;
    outcome;
    begin() {
        this.current = { turnId: randomUUID(), startedAtUnixMs: Date.now() };
        this.outcome = undefined;
        return this.current;
    }
    ensure() {
        return this.current ?? this.begin();
    }
    get currentTurn() {
        return this.current;
    }
    recordOutcome(outcome) {
        this.outcome = outcome;
    }
    /** Returns the turn to notify about and clears it, so each run notifies at most once. */
    settle() {
        const turn = this.current;
        if (!turn)
            return undefined;
        this.current = undefined;
        const outcome = this.outcome;
        this.outcome = undefined;
        return { ...turn, outcome, hookEventName: hookEventNameFor(outcome) };
    }
}
/**
 * node_repl answers `turn_ended` only after the current `js` execution finishes, and a cancelled `js`
 * keeps running inside the REPL until its own timeout, so the wait has to cover that.
 */
const TURN_ENDED_TIMEOUT_MS = 120_000;
/** Calls the runtime's `turn_ended` tool the way Codex's bundled hook does. Failures are logged only. */
export async function notifyTurnEnded(connection, sessionId, turn, log) {
    if (connection.isClosed())
        return false;
    const started = Date.now();
    try {
        const result = await connection.client.request("tools/call", {
            name: "turn_ended",
            arguments: {
                hook_event_name: turn.hookEventName,
                session_id: sessionId,
                turn_id: turn.turnId,
            },
        }, { timeoutMs: TURN_ENDED_TIMEOUT_MS });
        log.write("turn-ended", {
            hookEventName: turn.hookEventName,
            outcome: turn.outcome,
            turnId: turn.turnId,
            isError: result?.isError ?? false,
            durationMs: Date.now() - started,
        });
        return !result?.isError;
    }
    catch (error) {
        log.write("turn-ended-failed", {
            hookEventName: turn.hookEventName,
            turnId: turn.turnId,
            error: error instanceof Error ? error.message : String(error),
        });
        return false;
    }
}
//# sourceMappingURL=turn.js.map