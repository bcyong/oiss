import Ajv2020 from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";

/**
 * The checks oiss-validate runs, in the browser, so the Explorer can show what is wrong with records it still
 * loads. A record is checked against the envelope schema of its own OISS version (which picks the schema of its
 * record type), with the same formats (an RFC 3339 time with an offset, a GTIN's check digit, URIs), and then
 * against the spec's rules beyond JSON Schema: window order, a subject that matches the location, a StoreLayout's
 * unique ids and references, a shopper path's order and id rotation, synthetic GTINs, and no personal data in
 * extensions or vendor record types. Rule checks run only on a schema-valid record, as in oiss-validate.
 */

export interface Problem {
  /** Where in the record, such as data.window, or "" for the whole record. */
  path: string;
  message: string;
  /** "schema", or the name of the OISS rule. */
  rule: string;
}

/** Each version's schema files by file name, such as { "0.2": { "envelope.schema.json": {...} } }. */
export type SchemaSet = Record<string, Record<string, object>>;

const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const URI = /^[A-Za-z][A-Za-z0-9+.-]*:[^\s]*$/;
const URI_REFERENCE = /^[^\s]*$/;

/** GS1 mod-10 check digit, for GTIN-8/12/13/14 and GLN. */
export function gtinCheckDigitOk(digits: string): boolean {
  if (!/^\d{2,}$/.test(digits)) return false;
  const body = digits.slice(0, -1);
  const total = [...body].reverse().reduce((s, d, i) => s + Number(d) * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (total % 10)) % 10 === Number(digits.at(-1));
}

const ms = (v: string) => Date.parse(v);

/** Builds a checker from every known version's schemas. */
export function makeChecker(schemas: SchemaSet): (record: unknown) => Problem[] {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  ajv.addKeyword("x-oiss-vocabulary");
  ajv.addFormat("date-time", { type: "string", validate: (v: string) => TIME.test(v) && !Number.isNaN(ms(v)) });
  ajv.addFormat("gtin", { type: "string", validate: gtinCheckDigitOk });
  ajv.addFormat("uri", { type: "string", validate: (v: string) => URI.test(v) });
  ajv.addFormat("uri-reference", { type: "string", validate: (v: string) => URI_REFERENCE.test(v) });
  const envelopes = new Map<string, ValidateFunction>();
  for (const [version, files] of Object.entries(schemas)) {
    for (const schema of Object.values(files)) ajv.addSchema(withoutIfThen(schema));
    const env = files["envelope.schema.json"] as { $id: string } | undefined;
    if (env) envelopes.set(version, ajv.getSchema(env.$id)!);
  }
  const known = [...envelopes.keys()].join(", ");
  return (record: unknown): Problem[] => {
    const r = record as Record<string, unknown> | null;
    const version = r && typeof r === "object" ? r.oissversion : undefined;
    const validate = typeof version === "string" ? envelopes.get(version) : undefined;
    if (!validate) return [{ path: "oissversion", message: `version ${JSON.stringify(version)} isn't one the Explorer can check (it knows ${known})`, rule: "unsupported-version" }];
    if (!validate(record)) return dedupe((validate.errors ?? []).map((e) => ({ path: pathOf(e.instancePath, e.params), message: e.message ?? "is invalid", rule: "schema" })));
    return ruleProblems(record as Record<string, any>);
  };
}

/**
 * The schema with each if/then (none has an else) written as anyOf: [{ not: if }, { allOf: [if, then] }], which
 * means the same in JSON Schema 2020-12. Ajv forgets the properties other subschemas evaluated when an if fails,
 * then reports them under unevaluatedProperties, so every Task that isn't verified failed; written this way it
 * checks records as oiss-validate does. The schema files are unchanged.
 */
function withoutIfThen(node: unknown): any {
  if (Array.isArray(node)) return node.map(withoutIfThen);
  if (!node || typeof node !== "object") return node;
  const { if: cond, then, ...rest } = node as Record<string, unknown>;
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, withoutIfThen(v)]));
  if (cond === undefined || then === undefined || "else" in out) return cond === undefined ? out : { ...out, if: withoutIfThen(cond), ...(then !== undefined ? { then: withoutIfThen(then) } : {}) };
  const branch = { anyOf: [{ not: withoutIfThen(cond) }, { allOf: [withoutIfThen(cond), withoutIfThen(then)] }] };
  return { ...out, allOf: [...((out.allOf as unknown[]) ?? []), branch] };
}

/** "/data/window/start" as data.window.start, the way oiss-validate writes a path. */
function pathOf(pointer: string, params: Record<string, unknown>): string {
  const parts = pointer.split("/").slice(1).map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  const extra = typeof params.additionalProperty === "string" ? params.additionalProperty : typeof params.unevaluatedProperty === "string" ? params.unevaluatedProperty : typeof params.missingProperty === "string" ? params.missingProperty : undefined;
  if (extra) parts.push(extra);
  return parts.reduce((s, p) => (/^\d+$/.test(p) ? `${s}[${p}]` : s ? `${s}.${p}` : p), "");
}

/** Ajv reports a failing branch of every anyOf and oneOf; one line per place and message is enough to act on. */
function dedupe(ps: Problem[]): Problem[] {
  const seen = new Set<string>();
  return ps.filter((p) => !seen.has(`${p.path}|${p.message}`) && (seen.add(`${p.path}|${p.message}`), true));
}

// ---- OISS rules beyond JSON Schema, as in validator/oiss_validate/core.py ------------------------------------

function ruleProblems(record: Record<string, any>): Problem[] {
  const out: Problem[] = [];
  const data = record.data;
  const type: string = record.type;
  for (const [name, ext] of Object.entries((data.extensions ?? {}) as Record<string, any>)) if (ext && typeof ext === "object") out.push(...personalDataKeys(ext.data, `data.extensions.${name}.data`));
  if (!type.startsWith("oiss.")) out.push(...personalDataKeys(Object.fromEntries(Object.entries(data).filter(([k]) => k !== "provenance" && k !== "extensions")), "data"));
  if (data.window && ms(data.window.start) > ms(data.window.end)) out.push({ path: "data.window", message: "start is after end", rule: "window-order" });
  if (data.provenance?.synthetic)
    for (const [path, gtin] of gtins(data))
      if (!gtin.startsWith("02")) out.push({ path, message: `synthetic GTIN ${gtin} must use the GS1 restricted-circulation prefixes 20-29 (written 02... as 14 digits)`, rule: "synthetic-gtin" });
  if (type === "oiss.ShelfObservation" && data.location?.facing !== record.subject) out.push({ path: "data.location.facing", message: "must be present and equal subject (the facing id)", rule: "subject-matches-location" });
  else if (type === "oiss.ZoneMetric" && data.location?.zone !== record.subject) out.push({ path: "data.location.zone", message: "must be present and equal subject (the zone id)", rule: "subject-matches-location" });
  else if (type === "oiss.Task" && data.approval && ms(data.approval.approvedAt) > ms(record.time)) out.push({ path: "data.approval.approvedAt", message: "is later than the record's time; a task is approved before it is raised", rule: "approval-before-record" });
  else if (type === "oiss.Annotation" && (data as { about?: unknown[] }).about?.[0] !== record.subject) out.push({ path: "data.about", message: "must start with subject (the id of the record it comments on)", rule: "subject-matches-about" });
  else if ((type === "oiss.Item" || type === "oiss.SalesSummary" || type === "oiss.Inventory") && data.gtin !== record.subject) out.push({ path: "data.gtin", message: "must equal subject (the item's GTIN)", rule: "subject-matches-gtin" });
  else if (type === "oiss.StoreProfile" && record.subject !== record.oissstore) out.push({ path: "subject", message: "must equal oissstore (the store id)", rule: "subject-matches-store" });
  else if (type === "oiss.FeedStatus")
    (data.outages ?? []).forEach((o: { start: string; end: string }, i: number) => ms(o.start) > ms(o.end) && out.push({ path: `data.outages[${i}]`, message: "start is after end", rule: "window-order" }));
  else if (type === "oiss.StoreLayout") out.push(...storeLayoutProblems(record));
  else if (type === "oiss.ShopperPath") out.push(...shopperPathProblems(data));
  return out;
}

function gtins(data: Record<string, any>): [string, string][] {
  const out: [string, string][] = [];
  for (const key of ["observedGtin", "planogramGtin", "gtin"]) if (typeof data[key] === "string") out.push([`data.${key}`, data[key]]);
  (data.gtins ?? []).forEach((g: string, i: number) => out.push([`data.gtins[${i}]`, g]));
  (data.facings ?? []).forEach((f: { gtin?: string }, i: number) => f.gtin && out.push([`data.facings[${i}].gtin`, f.gtin]));
  return out;
}

function storeLayoutProblems(record: Record<string, any>): Problem[] {
  const out: Problem[] = [];
  const data = record.data;
  if (data.store.id !== record.oissstore || record.subject !== record.oissstore) out.push({ path: "data.store.id", message: "store id, subject and oissstore must all match", rule: "store-id" });
  const seen = new Map<string, string>();
  for (const kind of ["zones", "fixtures", "shelves", "facings", "cameras"])
    (data[kind] ?? []).forEach((item: { id: string }, i: number) => {
      if (seen.has(item.id)) out.push({ path: `data.${kind}[${i}].id`, message: `id ${item.id} is already used by ${seen.get(item.id)}`, rule: "unique-ids" });
      else seen.set(item.id, kind);
    });
  const ids = Object.fromEntries(["zones", "fixtures", "shelves"].map((k) => [k, new Set((data[k] ?? []).map((x: { id: string }) => x.id))])) as Record<string, Set<string>>;
  for (const [kind, field, parent] of [["fixtures", "zone", "zones"], ["shelves", "fixture", "fixtures"], ["facings", "shelf", "shelves"]] as const)
    (data[kind] ?? []).forEach((item: Record<string, string>, i: number) => {
      if (!ids[parent]!.has(item[field]!)) out.push({ path: `data.${kind}[${i}].${field}`, message: `${item[field]} is not in ${parent}`, rule: "map-references" });
    });
  (data.cameras ?? []).forEach((cam: { covers?: string[] }, i: number) =>
    (cam.covers ?? []).forEach((zone, j) => {
      if (!ids.zones!.has(zone)) out.push({ path: `data.cameras[${i}].covers[${j}]`, message: `${zone} is not in zones`, rule: "map-references" });
    }),
  );
  const floor = data.store.floor;
  for (const [kind, field] of [["zones", "polygon"], ["fixtures", "footprint"]] as const)
    (data[kind] ?? []).forEach((item: Record<string, { x: number; y: number }[]>, i: number) =>
      (item[field] ?? []).forEach((p, j) => {
        if (!(p.x >= 0 && p.x <= floor.width && p.y >= 0 && p.y <= floor.depth)) out.push({ path: `data.${kind}[${i}].${field}[${j}]`, message: "point is outside the floor plan", rule: "on-floor" });
      }),
    );
  return out;
}

function shopperPathProblems(data: Record<string, any>): Problem[] {
  const out: Problem[] = [];
  const times: number[] = data.points.map((p: { t: string }) => ms(p.t));
  if (times.some((b, i) => i > 0 && b < times[i - 1]!)) out.push({ path: "data.points", message: "points must be in time order", rule: "path-order" });
  if (times.length && (times[0]! < ms(data.window.start) || times.at(-1)! > ms(data.window.end))) out.push({ path: "data.points", message: "points must fall inside the window", rule: "path-window" });
  if (times.length && ms(data.idValidUntil) < times.at(-1)!) out.push({ path: "data.idValidUntil", message: "path id expired before the last point; rotate the id", rule: "path-id-rotation" });
  return out;
}

// Field names that say a field holds a person's identity: a backstop for spec/extensions.md, as in oiss-validate.
const PERSONAL_WORDS = new Set(["face", "faces", "biometric", "biometrics", "fingerprint", "voiceprint", "iris", "gait", "ssn", "passport", "email", "phone", "dob"]);
const PERSONAL_COMPOUNDS = new Set(["faceid", "faceembedding", "faceprint", "facialrecognition", "personembedding", "bodyembedding", "reid", "licenseplate", "socialsecurity", "dateofbirth", "birthdate", "homeaddress", "loyaltynumber", "loyaltyid", "cardnumber", "customername", "shoppername", "phonenumber"]);

function looksPersonal(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.some((w) => PERSONAL_WORDS.has(w))) return true;
  for (const n of [2, 3]) for (let i = 0; i + n <= words.length; i++) if (PERSONAL_COMPOUNDS.has(words.slice(i, i + n).join(""))) return true;
  return PERSONAL_COMPOUNDS.has(words.join(""));
}

function personalDataKeys(node: unknown, path: string): Problem[] {
  if (Array.isArray(node)) return node.flatMap((v, i) => personalDataKeys(v, `${path}[${i}]`));
  if (!node || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) => [
    ...(looksPersonal(key) ? [{ path: `${path}.${key}`, message: `${key} looks like biometric or personal data, which OISS records must not carry`, rule: "no-personal-data" }] : []),
    ...personalDataKeys(value, `${path}.${key}`),
  ]);
}
