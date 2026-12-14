// Fixed-size synthetic UTF-8 records sorted by numeric ID. No user text.
export const width = 128;
export const queries = ["notPresentXYZ", "τελευταίο", "repeat", "Zstart", "🙂", "REPEAT"];
export function dataset(n: number) {
    const data = Buffer.from(new SharedArrayBuffer(n * width));
    for (let i = 0; i < n; i++) {
        const chunk = data.subarray(i * width, (i + 1) * width);
        chunk.fill(97 + (i % 26));
        chunk.write("start " + i + " repeat repeat " + (i === n - 1 ? "τελευταίο🙂" : "codice αβ"));
        chunk[width - 2] = 90;
        chunk[width - 1] = 0;
    }
    return data;
}
export function lookup(data: Buffer) {
    return queries.map((query) => {
        const pattern = Buffer.from(query);
        const ids = [];
        let start = 0;
        while (ids.length < 50) {
            const pos = data.indexOf(pattern, start);
            if (pos < 0) break;
            const id = Math.floor(pos / width);
            ids.push(id);
            start = (id + 1) * width;
        }
        return ids;
    });
}
