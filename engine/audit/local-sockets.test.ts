import { test } from "node:test";
import { strict as assert } from "node:assert";
import { Socket, createServer } from "node:net";
import { once } from "node:events";
import { installLocalSockets } from "./local-sockets.mjs";

test("the optional test preload permits loopback and blocks nonlocal destinations before dialing", async (t) => {
    const server = createServer((socket) => socket.end());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const dial = Socket.prototype.connect;
    let calls = 0;
    Socket.prototype.connect = function (...args: Parameters<typeof dial>) {
        calls++;
        assert.equal(calls, 1, "unexpected socket escaped the wrapper");
        return Reflect.apply(dial, this, args);
    };
    t.after(() => {
        Socket.prototype.connect = dial;
    });
    installLocalSockets();
    const local = new Socket();
    local.connect(address.port, "127.0.0.1");
    await once(local, "connect");
    local.destroy();
    assert.equal(calls, 1);
    for (const options of [
        { port: 80, host: "example.invalid" },
        { port: 443, host: "192.0.2.1" },
        { port: 80, host: "127.0.0.1", lookup: () => {} },
        { path: "not-a-socket" },
    ]) {
        const peer = new Socket();
        const error = once(peer, "error");
        peer.connect(options);
        assert.equal((await error)[0].code, "BC2_NETWORK_DISABLED");
    }
    assert.equal(calls, 1);
});
