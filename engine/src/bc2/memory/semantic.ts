import type { verified } from "./episodic.js";
import { fail, opaque } from "../security/scope-isolation.js";

export type Original = ReturnType<typeof verified>;
export type Binding = Readonly<Omit<Original, "bytes">>;
export type Annotation = {
    sha256: string;
    source: string;
    subject: string;
    predicate: string;
    object: string;
    kind: "observation" | "decision" | "preference" | "inference";
    negative: boolean;
    exclusive: boolean;
    validity: { from: number; until: number | null } | null;
};
export type Entry = { event: Original; ref: string; claim: Annotation | null };

export function record(value: object, keys: string[]) {
    if (
        !value ||
        Object.getPrototypeOf(value) !== Object.prototype ||
        Reflect.ownKeys(value).length !== keys.length ||
        keys.some((k) => !Object.hasOwn(Object.getOwnPropertyDescriptor(value, k) ?? {}, "value"))
    )
        fail("INTEGRITY_ERROR");
}

export function snapshot(value: Annotation | null, digest: string) {
    if (value === null) return null;
    record(value, ["sha256", "source", "subject", "predicate", "object", "kind", "negative", "exclusive", "validity"]);
    const { sha256, source, subject, predicate, object, kind, negative, exclusive, validity } = value;
    if (
        sha256 !== digest ||
        ![source, subject, predicate, object].every(opaque) ||
        !["observation", "decision", "preference", "inference"].includes(kind) ||
        typeof negative !== "boolean" ||
        typeof exclusive !== "boolean"
    )
        fail("INTEGRITY_ERROR");
    const fields = {
        sha256,
        source,
        subject,
        predicate,
        object,
        kind,
        negative,
        exclusive,
    };
    if (validity === null) return { ...fields, validity: null };
    record(validity, ["from", "until"]);
    const { from, until } = validity;
    if (!Number.isSafeInteger(from) || from < 0 || (until !== null && (!Number.isSafeInteger(until) || until <= from)))
        fail("INTEGRITY_ERROR");
    return { ...fields, validity: { from, until } };
}
