import { homedir } from "node:os";
import { join } from "node:path";
/** Testing hook: pretend to run on another platform (`darwin`, `win32`, `linux`, ...). */
export const PLATFORM_OVERRIDE_VARIABLE = "PI_CODEX_COMPUTER_USE_PLATFORM";
/** Testing hook: use this Codex Desktop app bundle instead of the default locations (macOS). */
export const APP_PATH_OVERRIDE_VARIABLE = "PI_CODEX_COMPUTER_USE_APP_PATH";
/** Codex's own state directory variable; defaults to `~/.codex` like Codex does. */
export const CODEX_HOME_VARIABLE = "CODEX_HOME";
const PLATFORM_LABELS = {
    darwin: "macOS",
    win32: "Windows",
    linux: "Linux",
};
export function detectPlatform(env = process.env, hostPlatform = process.platform) {
    const override = env[PLATFORM_OVERRIDE_VARIABLE]?.trim();
    const platform = override || hostPlatform;
    const isSimulated = platform !== hostPlatform;
    const label = PLATFORM_LABELS[platform] ?? platform;
    if (platform === "darwin")
        return {
            supported: true,
            platform,
            label,
            verification: "verified",
            isSimulated,
        };
    if (platform === "win32")
        return {
            supported: true,
            platform,
            label,
            verification: "unverified",
            isSimulated,
        };
    return { supported: false, platform, label, isSimulated };
}
/** Mirrors Codex: `CODEX_HOME` when set and non-empty, otherwise `<home>/.codex`. */
export function resolveCodexHome(platform, env = process.env) {
    const explicit = env[CODEX_HOME_VARIABLE]?.trim();
    if (explicit)
        return explicit;
    if (platform.supported &&
        platform.platform === "win32" &&
        !platform.isSimulated) {
        const profile = env.USERPROFILE?.trim();
        if (profile)
            return join(profile, ".codex");
    }
    return join(homedir(), ".codex");
}
export function describePlatform(platform) {
    const simulated = platform.isSimulated ? ", simulated" : "";
    if (!platform.supported)
        return `${platform.label} (unsupported${simulated})`;
    const verification = platform.verification === "verified" ? "verified" : "untested";
    return `${platform.label} (${verification}${simulated})`;
}
//# sourceMappingURL=platform.js.map