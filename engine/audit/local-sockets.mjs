// Explicit opt-in for local Node test processes. This is a test aid, not
// OS isolation: native addons, subprocesses, UDP and DNS are outside it.
import { Socket } from "node:net";

export function installLocalSockets() {
    const connect = Socket.prototype.connect;
    Socket.prototype.connect = function (...args) {
        const [first, second] = Array.isArray(args[0]) ? args[0] : args;
        const opts =
            typeof first === "object"
                ? first
                : {
                      port: first,
                      host: typeof second === "string" ? second : undefined,
                  };
        if (opts?.port && !opts.path && !opts.lookup && (opts.host === "127.0.0.1" || opts.host === "::1")) {
            return Reflect.apply(connect, this, args);
        }
        const err = Object.assign(new Error("Only numeric loopback TCP is enabled in the BC2 test process"), {
            code: "BC2_NETWORK_DISABLED",
        });
        process.nextTick(() => this.destroy(err));
        return this;
    };
}
