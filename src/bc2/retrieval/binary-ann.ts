// Binary scalar quantization for one already verified matrix. The query
// stays in float precision. Each table maps one byte of signs to its
// partial dot product. Zero padding has no contribution in the final byte.
type Guard = () => void;

export function signCodes(values: Float32Array, dim: number, guard: Guard) {
    const stride = Math.ceil(dim / 8);
    const rows = values.length / dim;
    const codes = new Uint8Array(rows * stride);
    for (let row = 0; row < rows; row++) {
        if (row % 64 === 0) guard();
        for (let i = 0; i < dim; i++) codes[row * stride + (i >> 3)] |= Number(values[row * dim + i] >= 0) << (i & 7);
    }
    guard();
    return codes;
}

export function shortlist(codes: Uint8Array, query: Float32Array, guard: Guard) {
    const stride = Math.ceil(query.length / 8);
    const table = new Float64Array(stride * 256);
    for (let j = 0; j < stride; j++) {
        if (j % 32 === 0) guard();
        const base = j * 256;
        for (let bit = 0; bit < 8; bit++) {
            const x = query[j * 8 + bit] ?? 0;
            const size = 1 << bit;
            for (let i = base; i < base + size; i++) {
                table[i + size] = table[i] + x;
                table[i] -= x;
            }
        }
    }
    // Both operands have unit norm after scaling the sign vector by sqrt(d).
    // Keep the entire boundary bin so row order cannot break a tie.
    const n = codes.length / stride;
    const bins = new Uint16Array(n);
    const hist = new Uint16Array(4097);
    const scale = 2048 / Math.sqrt(query.length);
    for (let row = 0; row < n; row++) {
        if (row % 64 === 0) guard();
        let sum = 0;
        for (let j = 0; j < stride; j++) sum += table[j * 256 + codes[row * stride + j]];
        const bin = Math.min(4096, Math.max(0, Math.round(2048 + scale * sum)));
        bins[row] = bin;
        hist[bin]++;
    }
    let cut = hist.length;
    let kept = 0;
    while (cut > 0 && kept < Math.ceil(n / 4)) kept += hist[--cut];
    guard();
    return kept === n ? undefined : { bins, cut };
}
