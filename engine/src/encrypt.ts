import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as zlib from "node:zlib";
import { constants as bufferLimits, isUtf8 } from "node:buffer";
import { Decompress as ZstdWasmDecompress } from "fzstd";
import type { StateStoreCodec } from "acp-kernel/persist";

/**
 * Session-file storage encoding at rest: AES-256-GCM encryption (#708) and
 * zstd compression (#1080), applied around every StateStore write/read and
 * configured INDEPENDENTLY of each other.
 *
 * THREAT MODEL (#708): the proxy may run on untrusted nodes; session files
 * hold block summaries plus up to ~16k tokens of folded conversation per
 * session — effectively full conversation content (code, pasted credentials).
 * The key comes ONLY from the BILI_ENCRYPTION_KEY environment variable: a key
 * file next to the data sits on the same untrusted filesystem and defeats the
 * purpose.
 *
 * COMPRESSION (#1080, owner decision): session JSON is zstd-compressed only
 * when opted in (BILI_PERSIST_ZSTD=1/true); the default stays plain JSON for
 * recoverability and downgrade safety. Clients and tools never see the
 * on-disk format — the store decodes transparently and `bili export` renders
 * plaintext.
 *
 * FORMATS (v1):
 *   encrypted (BILIENC1):
 *     offset 0..7    magic "BILIENC1"
 *     offset 8       format version (0x01)
 *     offset 9       body mode (0x00 raw, 0x01 zstd)
 *     offset 10..21  GCM nonce (random per write)
 *     offset 22..    AES-256-GCM ciphertext, final 16 bytes = auth tag
 *   compressed (BILIZSTD1):
 *     offset 0..8    magic "BILIZSTD1"
 *     offset 9       format version (0x01)
 *     offset 10      body mode (0x00 raw, 0x01 zstd)
 *     offset 11..    body (JSON or zstd stream)
 *
 * Compression runs BEFORE encryption (GCM ciphertext is incompressible); the
 * mode byte records which, so each concern stays independently configurable.
 * node:zlib gained zstd in Node 22.15; on older runtimes the writer falls
 * back to a raw body and the reader uses the bundled fzstd WASM decoder, so a
 * file written by any supported version reads back on every supported one.
 */

export const ENCRYPT_MAGIC = Buffer.from("BILIENC1", "utf8");
export const ZSTD_MAGIC = Buffer.from("BILIZSTD1", "utf8");
const FORMAT_VERSION = 0x01;
const MODE_RAW = 0x00;
const MODE_ZSTD = 0x01;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const ENCRYPT_HEADER_LEN = ENCRYPT_MAGIC.length + 2 + NONCE_LEN;
const MIN_ENCRYPTED_LEN = ENCRYPT_HEADER_LEN + TAG_LEN;
const PLAIN_HEADER_LEN = ZSTD_MAGIC.length + 2;

/** Parse the BILI_ENCRYPTION_KEY value: hex or base64, must decode to
 *  exactly 32 bytes. Hex wins when both parse (a base64 string made only of
 *  hex digits is ambiguous — hex-first is the documented rule). Throws with
 *  an actionable message; the caller surfaces it as a startup crash (fail
 *  fast — never run silently unencrypted when the operator asked for it). */
export function parseEncryptionKey(value: string): Buffer {
    const v = value.trim();
    let buf: Buffer | null = null;
    if (/^[0-9a-fA-F]+$/.test(v) && v.length % 2 === 0) {
        buf = Buffer.from(v, "hex");
    } else if (/^[A-Za-z0-9+/]+={0,2}$/.test(v)) {
        buf = Buffer.from(v, "base64");
    }
    if (!buf || buf.length !== 32) {
        const got = buf ? `${buf.length} bytes` : "an undecodable value";
        throw new Error(
            `[encrypt] BILI_ENCRYPTION_KEY must be exactly 32 bytes encoded as hex (64 chars) or base64 — got ${got}`,
        );
    }
    return buf;
}

let zstdOverride: false | null = null;

/** Test hook: simulate runtimes without native zstd (pre-Node-22.15). Can
 *  only claim ABSENCE, never presence — encoding then falls back to a raw
 *  body and decoding uses the WASM path. */
export function _setZstdAvailableForTest(v: false | null): void {
    zstdOverride = v;
}

function zstdAvailable(): boolean {
    if (zstdOverride === false) return false;
    return typeof zlib.zstdCompressSync === "function" && typeof zlib.zstdDecompressSync === "function";
}

// Each UTF-16 code unit in a JS string needs at most three UTF-8 bytes.
// Even a cold restore cannot produce a longer valid session string.
const MAX_TEXT_BYTES = 3 * bufferLimits.MAX_STRING_LENGTH;
function tooLarge(): never {
    throw new RangeError("[storage] session exceeds decoded byte limit");
}
function inflateZstd(body: Buffer, maxBytes: number): Buffer {
    if (!body.length) throw new Error("[storage] empty zstd frame");
    // Round up the history workspace to a power of two, with the
    // decoder's minimum 1 KiB. Never raise the native default for cold reads.
    const windowLog = Math.max(10, Math.ceil(Math.log2(maxBytes)));
    if (zstdAvailable()) {
        try {
            const params = windowLog < 27 ? { [zlib.constants.ZSTD_d_windowLogMax]: windowLog } : undefined;
            return zlib.zstdDecompressSync(body, { maxOutputLength: maxBytes, params });
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ERR_BUFFER_TOO_LARGE" || code === "ZSTD_error_frameParameter_windowTooLarge") tooLarge();
            throw error;
        }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    // Coalesce short blocks so a byte-sized block cannot cost a Buffer
    // object per decoded byte. Only the last page may be partially used.
    const pageSize = 64 * 1024;
    const collect = (chunk: Uint8Array) => {
        if (chunk.length > maxBytes - total) tooLarge();
        for (let offset = 0; offset < chunk.length;) {
            const used = total % pageSize;
            if (!used) chunks.push(Buffer.allocUnsafe(Math.min(pageSize, maxBytes - total)));
            const n = Math.min(chunk.length - offset, pageSize - used);
            chunks[chunks.length - 1].set(chunk.subarray(offset, offset + n), used);
            offset += n;
            total += n;
        }
    };
    // fzstd allocates its history before emitting any output. Inspect
    // each frame first, then feed it separately to avoid recursive
    // dispatch over a long chain of tiny or skippable frames.
    let cursor = 0;
    while (cursor < body.length) {
        const start = cursor;
        const magic = body.readUInt32LE(cursor);
        cursor += 4;
        if ((magic >>> 4) === 0x184d2a5) {
            cursor += 4 + body.readUInt32LE(cursor);
            if (cursor > body.length) throw new Error("[storage] incomplete zstd frame");
            continue;
        }
        if (magic !== 0xfd2fb528) throw new Error("[storage] invalid zstd frame");
        const flag = body.readUInt8(cursor++);
        const single = !!(flag & 32);
        const descriptor = single ? 0 : body.readUInt8(cursor++);
        const dict = flag & 3;
        cursor += dict === 3 ? 4 : dict;
        const code = flag >>> 6;
        const width = code ? 2 ** code : Number(single);
        const size = width === 8 ? Number(body.readBigUInt64LE(cursor))
            : width ? body.readUIntLE(cursor, width) + (width === 2 ? 256 : 0) : 0;
        cursor += width;
        const base = 2 ** (10 + (descriptor >>> 3));
        const window = single ? size : base + (base / 8) * (descriptor & 7);
        if (size > maxBytes - total || window > 2 ** windowLog) tooLarge();
        for (;;) {
            const block = body.readUIntLE(cursor, 3);
            const kind = (block >>> 1) & 3;
            const length = block >>> 3;
            if (kind === 3 || length > 131072) throw new Error("[storage] invalid zstd block");
            cursor += 3 + (kind === 1 ? 1 : length);
            if (block & 1) break;
        }
        if (flag & 4) cursor += 4;
        if (cursor > body.length) throw new Error("[storage] incomplete zstd frame");
        const before = total;
        new ZstdWasmDecompress(collect).push(body.subarray(start, cursor), true);
        if (width && total - before !== size) throw new Error("[storage] inconsistent zstd frame length");
    }
    return Buffer.concat(chunks, total);
}

interface SessionCodec extends StateStoreCodec {
    decode(buf: Buffer, maxBytes?: number): string;
}

interface StorageCodecOptions {
    /** AES-256-GCM key (#708). Without one, BILIENC1 files cannot be read —
     *  they surface as an actionable corrupt-file error instead of garbage. */
    key?: Buffer | null;
    /** zstd-compress bodies (#1080, default false) — applies to BOTH formats;
     *  the mode byte records it, so compression stays independent of
     *  encryption. */
    compress?: boolean;
}

/** Build the StateStore codec for session files, or undefined when neither
 *  encryption nor compression applies (plain JSON on disk). decode()
 *  dispatches on magic — BILIENC1 → AES-256-GCM, BILIZSTD1 → zstd/raw,
 *  anything else passes through untouched (legacy plaintext) — so mixed
 *  trees load fine under any codec configuration.
 *  A decode failure throws and the kernel store treats the file as corrupt
 *  (warn + skip). */
export function createStorageCodec(opts: StorageCodecOptions = {}): SessionCodec | undefined {
    const key = opts.key ?? null;
    const compress = opts.compress ?? false;
    if (!key && !compress) return undefined;
    return {
        encode(data: string): Buffer {
            const plain = Buffer.from(data, "utf8");
            // Size guard (#1080 review): only frame-and-compress when it
            // actually shrinks the payload. Tiny sessions would otherwise
            // grow by the magic+header overhead, and — more important — an
            // uncompressed MODE_RAW body has no reason to be framed at all
            // when no key is set: unframed plain JSON maximizes backward
            // compatibility (a downgrade reads it natively).
            const useZstd = compress && zstdAvailable();
            let body = plain;
            let mode = MODE_RAW;
            if (useZstd) {
                const z = zlib.zstdCompressSync(plain);
                if (z.length < plain.length) {
                    body = z;
                    mode = MODE_ZSTD;
                }
            }
            if (!key && mode === MODE_RAW) return plain;
            const header = Buffer.from([FORMAT_VERSION, mode]);
            if (!key) {
                return Buffer.concat([ZSTD_MAGIC, header, body]);
            }
            const nonce = randomBytes(NONCE_LEN);
            const cipher = createCipheriv("aes-256-gcm", key, nonce);
            const ct = Buffer.concat([cipher.update(body), cipher.final()]);
            return Buffer.concat([ENCRYPT_MAGIC, header, nonce, ct, cipher.getAuthTag()]);
        },
        decode(buf: Buffer, limit = MAX_TEXT_BYTES): string {
            if (!Number.isSafeInteger(limit) || limit < 1) tooLarge();
            const maxBytes = Math.min(limit, MAX_TEXT_BYTES);
            if (buf.length >= ENCRYPT_MAGIC.length && buf.subarray(0, ENCRYPT_MAGIC.length).equals(ENCRYPT_MAGIC)) {
                return decryptEnvelope(buf, key, maxBytes);
            }
            if (buf.length >= ZSTD_MAGIC.length && buf.subarray(0, ZSTD_MAGIC.length).equals(ZSTD_MAGIC)) {
                return decompressEnvelope(buf, maxBytes);
            }
            if (buf.length > maxBytes) tooLarge();
            return buf.toString("utf8");
        },
    };
}

// v1 stores mode outside the GCM ciphertext. Check its domain and the
// decoded representation after authentication. In particular a zstd
// stream starts with bytes that cannot be UTF-8 session text. This
// preserves v1 framing and does not authenticate the header itself.
function decodeBody(body: Buffer, mode: number, maxBytes: number): string {
    if (mode !== MODE_RAW && mode !== MODE_ZSTD) throw new Error("[storage] unsupported session body mode");
    if (mode === MODE_RAW && body.length > maxBytes) tooLarge();
    const plain = mode === MODE_ZSTD ? inflateZstd(body, maxBytes) : body;
    if (!isUtf8(plain)) throw new Error("[storage] invalid UTF-8 in session body");
    return plain.toString("utf8");
}

function decryptEnvelope(buf: Buffer, key: Buffer | null, maxBytes: number): string {
    if (!key) {
        throw new Error("[storage] session file is BILIENC1-encrypted but no BILI_ENCRYPTION_KEY is set — cannot read it");
    }
    if (buf.length < MIN_ENCRYPTED_LEN || buf[ENCRYPT_MAGIC.length] !== FORMAT_VERSION) {
        throw new Error(`[encrypt] unsupported session file format version ${buf[ENCRYPT_MAGIC.length]}`);
    }
    const mode = buf[ENCRYPT_MAGIC.length + 1];
    const nonce = buf.subarray(ENCRYPT_HEADER_LEN - NONCE_LEN, ENCRYPT_HEADER_LEN);
    const tag = buf.subarray(buf.length - TAG_LEN);
    const ct = buf.subarray(ENCRYPT_HEADER_LEN, buf.length - TAG_LEN);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    const body = Buffer.concat([decipher.update(ct), decipher.final()]);
    return decodeBody(body, mode, maxBytes);
}

function decompressEnvelope(buf: Buffer, maxBytes: number): string {
    if (buf.length < PLAIN_HEADER_LEN || buf[ZSTD_MAGIC.length] !== FORMAT_VERSION) {
        throw new Error(`[storage] unsupported session file format version ${buf[ZSTD_MAGIC.length]}`);
    }
    const mode = buf[ZSTD_MAGIC.length + 1];
    const body = buf.subarray(PLAIN_HEADER_LEN);
    return decodeBody(body, mode, maxBytes);
}
