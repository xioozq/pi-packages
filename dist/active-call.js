/** Bridged tools run sequentially, so at most one call is active at a time. */
export class ActiveCallTracker {
    active;
    get current() {
        return this.active;
    }
    begin(call) {
        const active = { ...call, notes: [] };
        this.active = active;
        return active;
    }
    end(call) {
        if (this.active === call)
            this.active = undefined;
    }
}
//# sourceMappingURL=active-call.js.map