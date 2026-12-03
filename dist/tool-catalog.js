import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
const CATALOG_VERSION = 1;
/** Identifies one runtime plan and feature state; a cached catalog is reused only for the same key. */
export function catalogKey(plan, state) {
    return createHash("sha256")
        .update(JSON.stringify({ version: CATALOG_VERSION, plan, state }))
        .digest("hex");
}
export function isSameCatalog(a, b) {
    return (a.instructions === b.instructions &&
        JSON.stringify(a.tools) === JSON.stringify(b.tools));
}
function isToolList(value) {
    return (Array.isArray(value) &&
        value.every((tool) => typeof tool?.name === "string" &&
            typeof tool.inputSchema === "object" &&
            tool.inputSchema !== null));
}
/**
 * The server's last `initialize` instructions and `tools/list` result, stored so a later session can
 * register the same tools and start the server only when a tool is first called. Read and write
 * failures only cost a server start at `session_start`.
 */
export class ToolCatalogStore {
    path;
    constructor(path) {
        this.path = path;
    }
    async load(key) {
        try {
            const data = JSON.parse(await readFile(this.path, "utf8"));
            if (data?.version !== CATALOG_VERSION ||
                data.key !== key ||
                !isToolList(data.tools) ||
                (data.instructions !== undefined &&
                    typeof data.instructions !== "string"))
                return undefined;
            return { instructions: data.instructions, tools: data.tools };
        }
        catch {
            return undefined;
        }
    }
    async save(key, catalog) {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        const temporary = `${this.path}.${randomUUID()}.tmp`;
        try {
            await writeFile(temporary, `${JSON.stringify({
                version: CATALOG_VERSION,
                key,
                instructions: catalog.instructions,
                tools: catalog.tools,
            })}\n`, { mode: 0o600, flag: "wx" });
            await rename(temporary, this.path);
        }
        finally {
            await rm(temporary, { force: true });
        }
    }
}
//# sourceMappingURL=tool-catalog.js.map