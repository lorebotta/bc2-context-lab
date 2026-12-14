import { request } from "node:http";
import { Readable } from "node:stream";

// Plugin fixtures must send exactly the headers under test. Node fetch adds
// sec-fetch-mode, which the default egress protocol deliberately rejects.
// Do not filter caller headers or follow redirects. Loopback test peers only.
export function postPluginFixture(
    url: string,
    options: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
): Promise<Response> {
    const dest = new URL(url);
    if (
        dest.protocol !== "http:" ||
        dest.hostname !== "127.0.0.1" ||
        dest.username ||
        dest.password ||
        options.method !== "POST"
    )
        throw new Error("local POST only");
    return new Promise((resolve, reject) => {
        const req = request(
            dest,
            {
                method: "POST",
                signal: options.signal ?? AbortSignal.timeout(30000),
                headers: { "content-length": String(Buffer.byteLength(options.body)), ...options.headers },
            },
            (res) => {
                const headers = new Headers();
                for (let i = 0; i < res.rawHeaders.length; i += 2)
                    headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
                const status = res.statusCode!;
                if ([204, 205, 304].includes(status)) res.resume();
                resolve(
                    new Response(
                        [204, 205, 304].includes(status) ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>),
                        { status, headers },
                    ),
                );
            },
        );
        req.on("error", reject);
        req.end(options.body);
    });
}
