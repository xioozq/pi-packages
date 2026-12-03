import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpClient, StdioTransport, } from "@earendil-works/pi-mcp";
import { applyBrowserEnvironment, BROWSER_BACKENDS_VARIABLE, SURFACES_VARIABLE, TRUSTED_SERVICES_VARIABLE, } from "./runtime.js";
/** Codex speaks this version to the runtime (codex-mcp/src/rmcp_client.rs). */
export const PROTOCOL_VERSION = "2025-06-18";
export const PACKAGE_VERSION = "0.1.0";
export const DEFAULT_CLIENT_INFO = {
    name: "pi-codex-computer-use",
    version: PACKAGE_VERSION,
    title: "pi Codex Computer Use",
};
/**
 * Only these host variables reach the runtime underneath the `.mcp.json` environment, so shell
 * secrets never do (02-feasibility.json recommendedEnv.baseEnvironment).
 */
const BASE_ENV_KEYS = [
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "SHELL",
    "TERM",
    // Windows
    "SYSTEMROOT",
    "SYSTEMDRIVE",
    "WINDIR",
    "USERPROFILE",
    "USERNAME",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "TEMP",
    "TMP",
    "COMSPEC",
    "PATHEXT",
];
/** sky service keys as they appear in NODE_REPL_TRUSTED_SERVICES, per surface. */
const TRUSTED_SERVICE_KEYS = {
    browser: "browser",
    computer: "sky",
};
/** Compiled `runtime-supervisor.ts`, next to this module. */
export function supervisorScriptPath() {
    return join(dirname(fileURLToPath(import.meta.url)), "runtime-supervisor.js");
}
/**
 * The process that starts the runtime. With the computer surface on, a plan whose command is a bare
 * `node_repl` runs under Desktop's node (`RuntimePlan.supervisor`) so the Computer Use service sees
 * a Desktop-signed ancestor and accepts the IPC peer. Otherwise the plan's command runs unchanged.
 */
export function launchCommand(plan, state) {
    if (!plan.supervisor || !state.computerUse)
        return { command: plan.command, args: plan.args };
    return {
        command: plan.supervisor,
        args: [supervisorScriptPath(), plan.command, ...plan.args],
    };
}
export function enabledSurfaces(state) {
    const surfaces = [];
    if (state.browserUse)
        surfaces.push("browser");
    if (state.computerUse)
        surfaces.push("computer");
    return surfaces;
}
/**
 * `RuntimePlan.env` over an allow-listed base, with CUA_REPL_ENABLED_SURFACES derived from the flags
 * and NODE_REPL_TRUSTED_SERVICES filtered to the enabled services (omitted when absent or not a JSON
 * object, so the launcher computes it).
 */
export function composeEnvironment(plan, state, hostEnv = process.env) {
    const env = {};
    for (const key of BASE_ENV_KEYS) {
        const value = hostEnv[key];
        if (value !== undefined)
            env[key] = value;
    }
    Object.assign(env, plan.env);
    const surfaces = enabledSurfaces(state);
    env[SURFACES_VARIABLE] = surfaces.join(",");
    const wantedKeys = new Set(surfaces.map((surface) => TRUSTED_SERVICE_KEYS[surface]));
    const raw = plan.env[TRUSTED_SERVICES_VARIABLE];
    let trustedServicesSource = "filtered";
    let trustedServiceKeys = [];
    if (raw === undefined) {
        trustedServicesSource = "omitted-absent";
        delete env[TRUSTED_SERVICES_VARIABLE];
    }
    else {
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            parsed = undefined;
        }
        if (typeof parsed !== "object" ||
            parsed === null ||
            Array.isArray(parsed)) {
            trustedServicesSource = "omitted-unparsable";
            delete env[TRUSTED_SERVICES_VARIABLE];
        }
        else {
            const filtered = Object.fromEntries(Object.entries(parsed).filter(([key]) => wantedKeys.has(key)));
            trustedServiceKeys = Object.keys(filtered);
            env[TRUSTED_SERVICES_VARIABLE] = JSON.stringify(filtered);
        }
    }
    return {
        env: applyBrowserEnvironment(env, state.browserUse),
        surfaces: env[SURFACES_VARIABLE],
        trustedServiceKeys,
        trustedServicesSource,
    };
}
/** Records every message in both directions before handing it to the real transport. */
class LoggingTransport {
    inner;
    log;
    constructor(inner, log) {
        this.inner = inner;
        this.log = log;
    }
    start() {
        return this.inner.start();
    }
    send(message, options) {
        this.log.write("->", message);
        return this.inner.send(message, options);
    }
    close() {
        return this.inner.close();
    }
    onMessage(listener) {
        return this.inner.onMessage((message) => {
            this.log.write("<-", message);
            listener(message);
        });
    }
    onError(listener) {
        return this.inner.onError(listener);
    }
    onClose(listener) {
        return this.inner.onClose(listener);
    }
    setProtocolVersion(version) {
        this.inner.setProtocolVersion?.(version);
    }
}
/**
 * Starts one `cua_repl` process from the plan, completes `initialize` (2025-06-18, elicitation.form)
 * and `tools/list`. The caller decides when to start it (never from the extension factory).
 */
export async function openConnection(options) {
    const { plan, state, log } = options;
    const environment = composeEnvironment(plan, state, options.hostEnv);
    const launch = launchCommand(plan, state);
    const transport = new StdioTransport({
        command: launch.command,
        args: launch.args,
        env: environment.env,
        inheritEnv: false,
        stderr: "pipe",
        onStderr: (chunk) => log.write("stderr", chunk),
        closeTimeoutMs: 5_000,
    });
    const client = new McpClient({
        ...(options.clientInfo ?? DEFAULT_CLIENT_INFO),
        capabilities: { elicitation: { form: {} } },
        protocolVersion: PROTOCOL_VERSION,
        requestTimeoutMs: plan.startupTimeoutSec * 1000,
    });
    let elicitationHandler = options.elicitationHandler ??
        ((params) => {
            log.write("elicitation-unhandled", {
                message: params.message,
                meta: params._meta,
            });
            return { action: "cancel" };
        });
    client.setRequestHandler("elicitation/create", (params, context) => elicitationHandler((params ?? {}), context));
    const oversizedListeners = new Set();
    client.onError((error) => {
        log.write("client-error", error.message);
        // pi-mcp 1.3.0 discards an oversized frame and reports it as a plain Error without a code,
        // leaving the request it answered pending. The line-delimited stream stays usable, so the
        // in-flight call fails and the connection is kept.
        if (/^MCP stdio message exceeds \d+ bytes$/.test(error.message))
            for (const listener of [...oversizedListeners])
                listener(error);
    });
    let closed = false;
    const closeListeners = new Set();
    client.onClose(() => {
        closed = true;
        for (const listener of closeListeners)
            listener();
        closeListeners.clear();
    });
    // Field names avoid "key" so the log redaction leaves them readable.
    log.write("server-starting", {
        command: launch.command,
        args: launch.args,
        supervised: launch.command !== plan.command,
        source: plan.source,
        surfaces: environment.surfaces,
        trustedServices: environment.trustedServiceKeys,
        trustedServicesSource: environment.trustedServicesSource,
        browserBackends: environment.env[BROWSER_BACKENDS_VARIABLE],
        envVariables: Object.keys(environment.env).sort(),
    });
    const initialized = await client.connect(new LoggingTransport(transport, log));
    const tools = await client.listTools().catch(async (error) => {
        await client.close();
        throw error;
    });
    const startedAt = new Date().toISOString();
    log.write("server-connected", {
        pid: transport.pid,
        serverInfo: initialized.serverInfo,
        protocolVersion: initialized.protocolVersion,
        capabilities: initialized.capabilities,
        tools: tools.map((tool) => tool.name),
    });
    return {
        plan,
        state,
        environment,
        client,
        pid: transport.pid,
        serverInfo: initialized.serverInfo,
        protocolVersion: initialized.protocolVersion,
        instructions: initialized.instructions,
        tools,
        startedAt,
        setElicitationHandler(handler) {
            elicitationHandler = handler;
        },
        isClosed: () => closed,
        onClose(listener) {
            if (closed)
                listener();
            else
                closeListeners.add(listener);
            return () => closeListeners.delete(listener);
        },
        onOversizedResponse(listener) {
            oversizedListeners.add(listener);
            return () => oversizedListeners.delete(listener);
        },
        async close() {
            if (closed)
                return;
            log.write("server-closing", { pid: transport.pid });
            await client.close();
        },
    };
}
//# sourceMappingURL=connection.js.map