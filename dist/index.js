import { dirname, join } from "node:path";
import { getAgentDir, } from "@earendil-works/pi-coding-agent";
import { ActiveCallTracker } from "./active-call.js";
import { registerCodexComputerUseCommand } from "./commands.js";
import { composeEnvironment, openConnection, } from "./connection.js";
import { ApprovalStore, createElicitationHandler } from "./elicitation.js";
import { BridgeLog } from "./log.js";
import { discoverRuntime } from "./runtime.js";
import { DEFAULT_FEATURE_STATE, FeatureSettingsStore, } from "./settings.js";
import { catalogKey, isSameCatalog, ToolCatalogStore, } from "./tool-catalog.js";
import { registerBridgeTools } from "./tools.js";
import { notifyTurnEnded, TurnTracker } from "./turn.js";
export const SETTINGS_DIRECTORY_NAME = "codex-computer-use";
export const LOG_FILE_NAME = "mcp.log";
export const CATALOG_FILE_NAME = "tool-catalog.json";
export const APPROVALS_FILE_NAME = "approvals.json";
const STATUS_KEY = "codex-computer-use";
/** `<agentDir>/codex-computer-use/settings.json`, where agentDir honors `PI_CODING_AGENT_DIR`. */
export function defaultSettingsPath() {
    return join(getAgentDir(), SETTINGS_DIRECTORY_NAME, "settings.json");
}
function statusText(state, server) {
    const flag = (value) => (value ? "on" : "off");
    return `codex-cua: computer ${flag(state.computerUse)} · browser ${flag(state.browserUse)} · ${server}`;
}
function describeError(error) {
    return error instanceof Error ? error.message : String(error);
}
/** Settles with `promise`, or rejects with the abort reason once `signal` aborts first. */
function untilAborted(promise, signal) {
    if (signal.aborted)
        return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        promise
            .then(resolve, reject)
            .finally(() => signal.removeEventListener("abort", onAbort));
    });
}
/**
 * Extension entry. Loads the feature flags on `session_start` and registers the bridged tools. The
 * one `cua_repl` server starts on the first tool call when a cached tool catalog matches the runtime
 * plan and features, and at `session_start` otherwise. Forwards turn ends and restarts on settings
 * changes. Nothing starts in this factory itself.
 */
export default function codexComputerUseExtension(pi) {
    const settingsPath = defaultSettingsPath();
    const store = new FeatureSettingsStore(settingsPath);
    const log = new BridgeLog(join(dirname(settingsPath), LOG_FILE_NAME));
    const catalogStore = new ToolCatalogStore(join(dirname(settingsPath), CATALOG_FILE_NAME));
    const approvals = new ApprovalStore(join(dirname(settingsPath), APPROVALS_FILE_NAME));
    const turn = new TurnTracker();
    let settings = {
        source: "defaults",
        state: { ...DEFAULT_FEATURE_STATE },
    };
    let connection;
    /** Tools registered from a cached catalog while the server waits for the first tool call. */
    let standby;
    let pendingStart;
    /** Advanced by every stop, so a start finishing after one closes its own server. */
    let generation = 0;
    let registeredToolNames = [];
    let serverProblem;
    let notify;
    let sessionContext;
    const activeCalls = new ActiveCallTracker();
    const elicitationHandler = createElicitationHandler({
        activeCalls,
        getFallbackContext: () => sessionContext,
        log,
        approvals,
    });
    const describeServer = () => {
        if (connection && !connection.isClosed()) {
            const trusted = connection.environment.trustedServiceKeys.join(",");
            return `running (pid ${connection.pid ?? "?"}, surfaces ${connection.environment.surfaces || "(none)"}, trusted services ${trusted || "launcher default"}, since ${connection.startedAt})`;
        }
        if (!settings.state.computerUse && !settings.state.browserUse)
            return "not started (both features are off)";
        if (serverProblem)
            return `not running: ${serverProblem}`;
        if (standby)
            return pendingStart
                ? "starting"
                : "ready; starts on the first tool call";
        return "not started";
    };
    const shortServer = () => connection && !connection.isClosed()
        ? "running"
        : serverProblem
            ? "error"
            : standby
                ? "ready"
                : "off";
    const applyStatus = (ctx) => ctx.ui.setStatus(STATUS_KEY, statusText(settings.state, shortServer()));
    const bridgeDeps = {
        getConnection: () => connection,
        connect: async ({ signal, ctx, }) => {
            if (connection && !connection.isClosed())
                return connection;
            if (!pendingStart) {
                if (!standby)
                    return undefined;
                const starting = launch(ctx, standby.plan, standby.state, "first tool call", standby.key).finally(() => {
                    if (pendingStart === starting)
                        pendingStart = undefined;
                });
                pendingStart = starting;
            }
            return signal ? untilAborted(pendingStart, signal) : pendingStart;
        },
        ensureTurn: () => turn.ensure(),
        log,
        describeServer,
        // A cancelled js call means the user interrupted the run (Codex: Interrupt).
        onCancelled: () => turn.recordOutcome("aborted"),
        activeCalls,
    };
    const refreshTools = () => {
        registeredToolNames = registerBridgeTools(pi, connection ?? standby, bridgeDeps, registeredToolNames);
    };
    let pendingTurnEnded;
    const stopServer = async (reason) => {
        generation += 1;
        pendingStart = undefined;
        const current = connection;
        if (!current)
            return;
        connection = undefined;
        // Give an in-flight turn_ended a moment so a quitting session still notifies the runtime.
        if (pendingTurnEnded) {
            let timer;
            try {
                await Promise.race([
                    pendingTurnEnded,
                    new Promise((resolve) => {
                        timer = setTimeout(resolve, 3_000);
                        timer.unref();
                    }),
                ]);
            }
            finally {
                clearTimeout(timer);
            }
        }
        log.write("server-stop", { reason, pid: current.pid });
        try {
            await current.close();
        }
        catch (error) {
            log.write("server-stop-failed", {
                reason,
                error: describeError(error),
            });
            notify?.(`Codex Computer Use could not stop the cua_repl server: ${describeError(error)}`, "error");
        }
    };
    const launch = async (ctx, plan, state, reason, key) => {
        const startedGeneration = generation;
        let opened;
        try {
            opened = await openConnection({
                plan,
                state,
                log,
                elicitationHandler,
            });
        }
        catch (error) {
            if (startedGeneration !== generation)
                return undefined;
            standby = undefined;
            serverProblem = describeError(error);
            log.write("server-start-failed", { reason, error: serverProblem });
            notify?.(`Codex Computer Use could not start the cua_repl server: ${serverProblem}`, "error");
            refreshTools();
            applyStatus(ctx);
            return undefined;
        }
        if (startedGeneration !== generation) {
            // The session stopped or replaced the server while this one was starting.
            log.write("server-stop", {
                reason: `superseded while starting: ${reason}`,
                pid: opened.pid,
            });
            await opened.close().catch((error) => log.write("server-stop-failed", {
                reason,
                error: describeError(error),
            }));
            return undefined;
        }
        connection = opened;
        opened.onClose(() => {
            if (connection !== opened)
                return;
            connection = undefined;
            serverProblem = "the cua_repl server exited";
            log.write("server-closed-unexpectedly", { pid: opened.pid });
            refreshTools();
            applyStatus(ctx);
            notify?.("Codex Computer Use: the cua_repl server exited; its tools are hidden until the next restart.", "warning");
        });
        const cached = standby;
        standby = undefined;
        // Tools registered from a matching cache already carry these definitions.
        if (!cached || !isSameCatalog(cached, opened)) {
            if (cached)
                log.write("tool-catalog-changed", { reason });
            refreshTools();
            catalogStore.save(key, opened).catch((error) => log.write("tool-catalog-save-failed", {
                error: describeError(error),
            }));
        }
        applyStatus(ctx);
        return opened;
    };
    const prepareServer = async (ctx, reason) => {
        await stopServer(`restart: ${reason}`);
        serverProblem = undefined;
        standby = undefined;
        const { state } = settings;
        if (!state.computerUse && !state.browserUse) {
            log.write("server-not-started", {
                reason,
                cause: "both features off",
            });
            refreshTools();
            applyStatus(ctx);
            return;
        }
        const discovery = await discoverRuntime();
        if (discovery.kind === "unavailable") {
            serverProblem = discovery.message;
            log.write("server-not-started", {
                reason,
                cause: discovery.reason,
                message: discovery.message,
            });
            notify?.(`Codex Computer Use: ${discovery.message}`, "error");
            refreshTools();
            applyStatus(ctx);
            return;
        }
        const key = catalogKey(discovery, state);
        const cached = await catalogStore.load(key);
        if (cached) {
            // Most sessions never call these tools; start the server only when one does.
            standby = {
                plan: discovery,
                state,
                environment: composeEnvironment(discovery, state),
                ...cached,
                key,
            };
            log.write("server-deferred", {
                reason,
                cause: "starts on the first tool call",
            });
            refreshTools();
            applyStatus(ctx);
            return;
        }
        await launch(ctx, discovery, state, reason, key);
    };
    pi.on("session_start", async (event, ctx) => {
        notify = (message, type) => {
            ctx.ui.notify(message, type);
            // No-UI modes implement notify as a no-op; keep failures visible there too.
            if (!ctx.hasUI)
                process.stderr.write(`${message}\n`);
        };
        sessionContext = ctx;
        settings = await store.load();
        if (settings.source === "invalid") {
            const message = `Codex Computer Use: ${settings.error}. Both features are off for this session.`;
            notify(message, "error");
        }
        await prepareServer(ctx, `session_start:${event.reason}`);
    });
    pi.on("agent_start", () => {
        const started = turn.begin();
        log.write("agent-start", { turnId: started.turnId });
    });
    pi.on("agent_end", (event) => {
        // pi skips agent_before_settle for aborted runs; the last assistant message still says so.
        const last = [...event.messages]
            .reverse()
            .find((message) => message.role === "assistant");
        const stopReason = last && "stopReason" in last ? last.stopReason : undefined;
        const errorMessage = last && "errorMessage" in last ? last.errorMessage : undefined;
        log.write("agent-end", {
            turnId: turn.currentTurn?.turnId,
            stopReason,
            errorMessage,
        });
        // pi reports an abort during tool execution as an error whose message names the abort.
        if (stopReason === "aborted" ||
            (stopReason === "error" &&
                typeof errorMessage === "string" &&
                /aborted/i.test(errorMessage)))
            turn.recordOutcome("aborted");
    });
    pi.on("agent_before_settle", (event) => {
        log.write("agent-before-settle", {
            outcome: event.outcome,
            turnId: turn.currentTurn?.turnId,
        });
        turn.recordOutcome(event.outcome);
    });
    pi.on("agent_settled", (_event, ctx) => {
        const settled = turn.settle();
        log.write("agent-settled", {
            turnId: settled?.turnId,
            outcome: settled?.outcome,
            hookEventName: settled?.hookEventName,
            serverRunning: Boolean(connection && !connection.isClosed()),
        });
        if (!settled || !connection)
            return;
        // Not awaited: node_repl answers only after a still-running (cancelled) js call finishes.
        const notified = notifyTurnEnded(connection, ctx.sessionManager.getSessionId(), settled, log).finally(() => {
            if (pendingTurnEnded === notified)
                pendingTurnEnded = undefined;
        });
        pendingTurnEnded = notified;
    });
    pi.on("session_shutdown", async (event) => {
        await stopServer(`session_shutdown:${event.reason}`);
    });
    registerCodexComputerUseCommand(pi, {
        settingsPath,
        getSettings: () => settings,
        updateState: async (next, ctx) => {
            await store.save(next);
            settings = { source: "file", state: next };
            await prepareServer(ctx, "settings-change");
        },
        describeServer,
        log,
    });
}
export { ActiveCallTracker } from "./active-call.js";
export { BROWSER_FAMILY, browserPrerequisiteChecks, locateChromeDiagnostics, } from "./browser-checks.js";
export { CHECK_COMMAND_NAME, COMMAND_NAME, COMMAND_USAGE } from "./commands.js";
export { composeEnvironment, DEFAULT_CLIENT_INFO, enabledSurfaces, openConnection, PROTOCOL_VERSION, } from "./connection.js";
export { checkServiceConnection, } from "./connection-check.js";
export { AUTO_APPROVE_RESPONSE, buildOptions, classify, createElicitationHandler, DECLINE_REASONS, declineWithMessage, formatDialogTitle, isMessageOnlySchema, parseFormFields, responseForChoice, } from "./elicitation.js";
export { checkPrerequisites, formatPrerequisiteReport, formatSetupGuide, } from "./install.js";
export { BridgeLog, redactSecrets } from "./log.js";
export { APP_PATH_OVERRIDE_VARIABLE, CODEX_HOME_VARIABLE, describePlatform, detectPlatform, PLATFORM_OVERRIDE_VARIABLE, resolveCodexHome, } from "./platform.js";
export { applyBrowserEnvironment, BROWSER_BACKENDS_VARIABLE, CODEX_DESKTOP_BUNDLE_ID, CUA_REPL_SERVER_NAME, describeRuntime, discoverRuntime, locateServiceApp, pluginCacheDir, readRuntimeManifest, SERVICE_APP_NAME, SERVICE_APP_PATH_VARIABLE, SURFACES_VARIABLE, TRUSTED_SERVICES_VARIABLE, } from "./runtime.js";
export { DEFAULT_FEATURE_STATE, DISABLED_FEATURE_STATE, describeFeatureState, FeatureSettingsStore, SettingsError, validateFeatureState, } from "./settings.js";
export { catalogKey, isSameCatalog, ToolCatalogStore, } from "./tool-catalog.js";
export { BYTES_PER_TOKEN, bridgeToolName, buildCallMeta, convertCallToolResult, EXPOSED_TOOLS, NAMESPACE_NAME, registerBridgeTools, SERVER_NAME, TOOL_NAMES, truncateMiddle, } from "./tools.js";
export { hookEventNameFor, notifyTurnEnded, TurnTracker, } from "./turn.js";
//# sourceMappingURL=index.js.map