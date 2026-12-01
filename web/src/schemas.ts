import { makeChecker, type SchemaSet } from "./recordCheck.ts";

/**
 * Every OISS version's schemas, bundled at build time, and the record checker built from them, for the Explorer.
 * Built on first use: compiling the schemas takes a moment the other pages don't need.
 */
const files = import.meta.glob<object>("../../schemas/v*/*.schema.json", { eager: true, import: "default" });

export const SCHEMAS: SchemaSet = {};
for (const [path, schema] of Object.entries(files)) {
  const m = /schemas\/v(\d+\.\d+)\/([^/]+)$/.exec(path);
  if (m) (SCHEMAS[m[1]!] ??= {})[m[2]!] = schema;
}

let checker: ReturnType<typeof makeChecker> | undefined;
export const checkRecord = (record: unknown) => (checker ??= makeChecker(SCHEMAS))(record);
