import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AssistantPanel, type ChatEntry } from "./AssistantPanel.tsx";
import { recordsQuestions } from "./assistant/agents.ts";
import type { Looker } from "./assistant/look.ts";
import { SECOND_LOOK_LIMITS } from "./assistant/secondLookShared.ts";
import type { Proposal } from "./assistant/tools.ts";
import type { Approval } from "./approve.ts";
import { clock, indexDay, secondsOf, type IndexedDay } from "./day.ts";
import { summarize, typeName } from "./describe.ts";
import { approveInExplorer } from "./explorerApprove.ts";
import { fromDayFiles, readTexts, type ExplorerData, type LoadedText, type Unread } from "./explorerLoad.ts";
import { Inspector } from "./Inspector.tsx";
import { loadGoldenDay } from "./load.ts";
import type { AnyRecord } from "./oiss.ts";
import { lookAt } from "./secondLook.ts";
import { shelfPicture } from "./shelfPicture.ts";
import type { Problem } from "./recordCheck.ts";
import { checkRecord } from "./schemas.ts";

/**
 * The OISS Explorer: OISS records on their own, without the demo's simulation. Load the sample day, a day folder
 * of OISS records from any producer, several days, or records pasted or dropped on their own; list them by type,
 * find one, inspect it field by field or as JSON with any problems against its schemas, and ask the store about
 * them, answered from the records alone. Loading is lenient, and whatever isn't read, or is wrong, is shown.
 */

const PAGE = 200;
const READABLE = /\.(json|jsonl|ndjson)$/i;
/** Images and clips an Evidence record may point to, loaded with the records. */
const MEDIA = /\.(jpe?g|png|webp|gif|mp4|webm|mov)$/i;
const noPeers = () => Promise.resolve([]);
/** The record types in the order the spec lists them; any other type follows. */
const TYPE_ORDER = ["oiss.StoreLayout", "oiss.ShelfObservation", "oiss.ZoneMetric", "oiss.ShopperPath", "oiss.Incident", "oiss.Evidence", "oiss.Task", "oiss.Annotation"];

interface Loaded {
  texts: LoadedText[];
  media: { name: string; file: File }[];
}

const hidden = (name: string) => name.split("/").pop()!.startsWith(".");

/** Every readable file in what was dropped: files, and folders read all the way down. */
async function dropped(dt: DataTransfer): Promise<Loaded> {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  const files: { name: string; file: File }[] = [];
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      files.push({ name: entry.fullPath.replace(/^\//, ""), file });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // A folder's entries come in batches until an empty one.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const e of batch) await walk(e);
    }
  };
  if (entries.length) for (const e of entries) await walk(e);
  else for (const file of dt.files) files.push({ name: file.name, file });
  return split(files);
}

const picked = (list: FileList | null): Promise<Loaded> => split([...(list ?? [])].map((file) => ({ name: file.webkitRelativePath || file.name, file })));

async function split(files: { name: string; file: File }[]): Promise<Loaded> {
  const keep = files.filter((f) => !hidden(f.name));
  return {
    texts: await Promise.all(keep.filter((f) => READABLE.test(f.name)).map(async (f) => ({ name: f.name, text: await f.file.text() }))),
    media: keep.filter((f) => MEDIA.test(f.name)),
  };
}

/** The loaded file an Evidence uri names: by its path, ignoring any scheme, host or query, else by its file name. */
function mediaMatcher(urls: Map<string, string>): (uri: string) => string | undefined {
  const names = [...urls.keys()];
  return (uri: string) => {
    const path = uri.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").replace(/[?#].*$/, "").replace(/^\/+/, "");
    if (!path) return undefined;
    const hit = names.find((n) => n.endsWith(path) || path.endsWith(n)) ?? names.find((n) => n.split("/").pop() === path.split("/").pop());
    return hit ? urls.get(hit) : undefined;
  };
}

/** A loaded image as a JPEG data URL small enough for the vision model: at most 1280 pixels on its long side. */
async function asJpeg(url: string): Promise<string> {
  const img = new Image();
  img.src = url;
  await img.decode();
  const scale = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
  for (const quality of [0.85, 0.7, 0.5]) {
    const data = canvas.toDataURL("image/jpeg", quality);
    // A data URL's base64 is about 4/3 of the bytes it holds.
    if ((data.length * 3) / 4 < SECOND_LOOK_LIMITS.maxImageBytes * 0.9) return data;
  }
  throw new Error("The image is too large to send to the vision model.");
}

/** The latest record's time, rounded up to the minute: when a loaded day's agent looks by default. */
function latestT(day: IndexedDay, records: AnyRecord[]): number {
  const last = [...records].reverse().find((r) => r.type !== "oiss.StoreLayout") ?? records.at(-1);
  const t = last ? secondsOf(day, last.time) : day.close;
  return Math.min(24 * 3600 - 60, Math.max(0, Math.ceil(t / 60) * 60));
}

/** Shows a record's JSON if the record inspector can't show it, such as a record with fields the demo doesn't know. */
class InspectorBoundary extends Component<{ record: AnyRecord; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(prev: { record: AnyRecord }) {
    if (prev.record !== this.props.record && this.state.failed) this.setState({ failed: false });
  }
  render() {
    return this.state.failed ? <RawRecord record={this.props.record} note="This record has fields the inspector can't show, so here is its JSON." /> : this.props.children;
  }
}

function RawRecord({ record, note }: { record: AnyRecord; note?: string }) {
  return (
    <div className="ex-raw">
      <h2>
        {typeName(record.type)} <code>{record.id}</code>
      </h2>
      <p className="muted">{note ?? `${record.time}, from ${record.source}`}</p>
      <pre>{JSON.stringify(record, null, 2)}</pre>
    </div>
  );
}

/** A record's problems, and why the agents leave it out if they do. */
function RecordIssues({ problems, leftOut }: { problems?: Problem[]; leftOut?: string }) {
  if (!problems?.length && !leftOut) return null;
  return (
    <div className="ex-issues" role="note">
      {leftOut && <p>{leftOut}</p>}
      {problems?.length ? (
        <>
          <p>
            <strong>
              {problems.length} problem{problems.length === 1 ? "" : "s"}
            </strong>{" "}
            against this record's OISS {problems[0]!.rule === "unsupported-version" ? "version" : "schemas and rules"}:
          </p>
          <ul>
            {problems.map((p, i) => (
              <li key={i}>
                <code>{p.path || "(record)"}</code> {p.message} <span className="muted">[{p.rule}]</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

function Loader({ onLoad, busy }: { onLoad: (what: string, load: () => Promise<Loaded | "sample">) => void; busy: string | null }) {
  const [paste, setPaste] = useState("");
  const [dragging, setDragging] = useState(false);
  const folder = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  return (
    <section
      className={`ex-loader${dragging ? " dragging" : ""}`}
      aria-label="Load records"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        const dt = e.dataTransfer;
        onLoad("the dropped files", () => dropped(dt));
      }}
    >
      <div className="ex-load-row">
        <button type="button" className="btn-primary" disabled={!!busy} onClick={() => onLoad("the sample day", async () => "sample")}>
          Load the sample day
        </button>
        <button type="button" disabled={!!busy} onClick={() => folder.current?.click()}>
          Open a day folder
        </button>
        <button type="button" disabled={!!busy} onClick={() => files.current?.click()}>
          Open files
        </button>
        <span className="muted">or drop folders or files here, images and clips included. Nothing is uploaded: the records stay in this browser.</span>
        <input ref={folder} type="file" hidden multiple {...{ webkitdirectory: "" }} onChange={(e) => onLoad("the folder", () => picked(e.target.files))} />
        <input ref={files} type="file" hidden multiple accept=".json,.jsonl,.ndjson,image/*,video/*" onChange={(e) => onLoad("the files", () => picked(e.target.files))} />
      </div>
      <details className="ex-paste">
        <summary>Paste records</summary>
        <label htmlFor="ex-paste-text">One record as JSON, a JSON array of records, or JSON Lines (one record per line). Include the StoreLayout to ask the store.</label>
        <textarea id="ex-paste-text" rows={6} value={paste} onChange={(e) => setPaste(e.target.value)} spellCheck={false} placeholder='{"specversion": "1.0", "id": "…", "type": "oiss.ZoneMetric", …}' />
        <button type="button" disabled={!!busy || !paste.trim()} onClick={() => onLoad("the pasted records", async () => ({ texts: [{ name: "pasted", text: paste }], media: [] }))}>
          Read the pasted records
        </button>
      </details>
      {busy && (
        <p className="muted" role="status">
          Reading {busy}…
        </p>
      )}
    </section>
  );
}

const REASON_LABEL: Record<Unread["reason"], string> = {
  "not-json": "Not JSON",
  "not-a-record": "Not an OISS record",
  "repeated-id": "Repeated id",
  "unknown-type": "Type OISS doesn't define",
  "unknown-version": "OISS version the agents can't read",
  "other-store": "Another store",
};

/** Why the agent leaves a record out, for the record itself. */
const LEFT_OUT: Partial<Record<Unread["reason"], string>> = {
  "unknown-type": "The agent leaves this record out: its type isn't one OISS defines, so it is listed only.",
  "unknown-version": "The agent leaves this record out: it names an OISS version the agent can't read.",
  "other-store": "The agent leaves this record out: it is from another store than the StoreLayout's.",
};

export function Explorer() {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [data, setData] = useState<ExplorerData | null>(null);
  const [day, setDay] = useState<IndexedDay | null>(null);
  const [indexError, setIndexError] = useState<string>();
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string>();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panel, setPanel] = useState<"record" | "ask">("record");
  const [types, setTypes] = useState<Set<string>>(new Set());
  const [only, setOnly] = useState<{ label: string; ids: Set<string> } | null>(null);
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [chat, setChat] = useState<ChatEntry[]>([]);
  const [t, setT] = useState(0);
  const [mediaUrls, setMediaUrls] = useState<Map<string, string>>(new Map());

  // Images and clips loaded with the records, as addresses the page can show; released when others replace them.
  useEffect(() => () => mediaUrls.forEach((u) => URL.revokeObjectURL(u)), [mediaUrls]);
  const mediaFor = useMemo(() => mediaMatcher(mediaUrls), [mediaUrls]);

  const use = (next: ExplorerData) => {
    setData(next);
    setChat([]);
    setSelectedId(null);
    setTypes(new Set());
    setOnly(null);
    setQuery("");
    setShown(PAGE);
    setPanel("record");
    if (!next.files) return setDay(null);
    try {
      const d = indexDay(next.files);
      setDay(d);
      setT(latestT(d, next.records));
      setIndexError(undefined);
    } catch (err) {
      setDay(null);
      setIndexError(err instanceof Error ? err.message : String(err));
    }
  };

  const load = (what: string, read: () => Promise<Loaded | "sample">) => {
    setBusy(what);
    setFailure(undefined);
    (async () => {
      const got = await read();
      if (got === "sample") {
        setLoaded(null);
        setMediaUrls(new Map());
        return fromDayFiles(await loadGoldenDay(), checkRecord);
      }
      setLoaded(got);
      setMediaUrls(new Map(got.media.map((m) => [m.name, URL.createObjectURL(m.file)])));
      return readTexts(got.texts, { check: checkRecord });
    })()
      .then((next) => (next.records.length ? use(next) : setFailure(`No OISS records were found in ${what}.${[...next.unread.map((u) => u.message), ...next.notes].map((s) => ` ${s}`).join("")}`)))
      .catch((err) => setFailure(`Couldn't read ${what}: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => setBusy(null));
  };

  const pickDay = (key: string) => {
    if (!loaded) return;
    setBusy("that day");
    readTexts(loaded.texts, { check: checkRecord, day: key })
      .then(use)
      .finally(() => setBusy(null));
  };

  // An approved proposal adds the Task record a store's task system would raise, and opens it.
  // A look the records agent asks for reads the image an Evidence record points to: the frame the sample day's
  // simulator draws, or the file loaded with the records. Its verdict is added to the records as an Annotation on
  // the read that cites the image, so the read itself stands.
  const lookSeq = useRef(0);
  const looker: Looker = async (targets, at) => {
    if (!day || !data?.files) return targets.map((target) => ({ target, ok: false as const, error: "There is no store loaded." }));
    const base = Math.max(lookSeq.current, data.records.filter((r) => /-look-\d{3}$/.test(r.id) && r.type === "oiss.ShelfObservation").length);
    lookSeq.current = base + targets.length;
    const outcomes = await Promise.all(
      targets.map(async (target, i) => {
        const ev = target.evidence ? day.evidence.get(target.evidence) : undefined;
        if (!ev) return { target, ok: false as const, error: "That Evidence record isn't in the records." };
        try {
          let picture: { image: string; closeUp?: string };
          if (day.files.origin !== "imported") {
            const drawn = await shelfPicture(day.files, target.facing, secondsOf(day, ev.data.window.end));
            if (!drawn) return { target, ok: false as const, error: "Couldn't draw the frame this Evidence record points to." };
            picture = { image: drawn.url, closeUp: drawn.closeUp };
          } else {
            const media = mediaFor(ev.data.uri);
            if (!media) return { target, ok: false as const, error: `The image ${ev.data.uri} wasn't loaded with the records, so there is nothing to look at.` };
            picture = { image: await asJpeg(media) };
          }
          return await lookAt(day, target, at, base + i + 1, picture);
        } catch (err) {
          return { target, ok: false as const, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    );
    const made = outcomes.flatMap((o) => (o.ok ? [o.annotation] : []));
    if (made.length) {
      const files = { ...data.files, records: { ...data.files.records, annotations: [...(data.files.records.annotations ?? []), ...made] } };
      const issues = new Map(data.issues);
      for (const r of made) {
        const found = checkRecord(r);
        if (found.length) issues.set(r.id, found);
      }
      setData({ ...data, files, records: [...data.records, ...made], issues });
      setDay(indexDay(files));
    }
    return outcomes;
  };

  const approve = async (p: Proposal): Promise<Approval> => {
    if (!day || !data?.files) return { state: "rejected", reason: "There is no store loaded.", at: t };
    const { record, result } = approveInExplorer(day, t, p);
    if (record) {
      const files = { ...data.files, records: { ...data.files.records, tasks: [...(data.files.records.tasks ?? []), record] } };
      const issues = new Map(data.issues);
      const p2 = checkRecord(record);
      if (p2.length) issues.set(record.id, p2);
      setData({ ...data, files, records: [...data.records, record], issues });
      setDay(indexDay(files));
      setSelectedId(record.id);
    }
    return result;
  };

  const records = data?.records ?? [];
  const byId = useMemo(() => new Map(records.map((r) => [r.id, r])), [records]);
  /** Why the agents leave a record out, by id. */
  const leftOut = useMemo(() => {
    const m = new Map<string, string>();
    for (const u of data?.unread ?? []) if (u.ids && u.reason !== "repeated-id") for (const id of u.ids) m.set(id, LEFT_OUT[u.reason] ?? "The agent leaves this record out.");
    return m;
  }, [data]);
  const counts = useMemo(() => {
    const c = new Map<string, number>();
    for (const r of records) c.set(r.type, (c.get(r.type) ?? 0) + 1);
    return [...c].sort((a, b) => (TYPE_ORDER.indexOf(a[0]) + 1 || 99) - (TYPE_ORDER.indexOf(b[0]) + 1 || 99) || a[0].localeCompare(b[0]));
  }, [records]);
  const haystack = useMemo(() => records.map((r) => `${r.id} ${r.type} ${r.subject ?? ""} ${r.source} ${JSON.stringify((r.data as { location?: unknown }).location ?? "")}`.toLowerCase()), [records]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return records.filter((r, i) => (!types.size || types.has(r.type)) && (!only || only.ids.has(r.id)) && (!q || haystack[i]!.includes(q)));
  }, [records, haystack, types, query, only]);

  const selected = selectedId ? byId.get(selectedId) : undefined;
  const inspect = (id: string) => {
    if (!byId.has(id)) return;
    setSelectedId(id);
    setPanel("record");
  };
  const toggle = (type: string) => {
    setShown(PAGE);
    setTypes((s) => {
      const next = new Set(s);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  };
  const showOnly = (label: string, ids: Iterable<string>) => {
    setShown(PAGE);
    setOnly((o) => (o?.label === label ? null : { label, ids: new Set(ids) }));
  };
  const describe = (r: AnyRecord) => {
    if (!day || leftOut.has(r.id)) return r.subject ?? "";
    try {
      return summarize(day, r);
    } catch {
      return r.subject ?? "";
    }
  };
  const issueCount = data?.issues.size ?? 0;
  const unreadRecords = (data?.unread ?? []).filter((u) => u.ids?.length);

  return (
    <main id="main-content" className="explorer">
      <div className="ex-head">
        <h1>OISS Explorer</h1>
        <p className="lede">See what OISS records look like, without the demo's simulation. Load a day of records, list and inspect them, and ask the store about them, answered from the records alone.</p>
      </div>

      <Loader onLoad={load} busy={busy} />
      {failure && (
        <p className="ex-failure" role="alert">
          {failure}
        </p>
      )}

      {data && (
        <section className="ex-summary" aria-label="What was loaded">
          <p>
            {data.files ? (
              <>
                Store <strong>{data.files.store}</strong>, <strong>{data.files.date}</strong>:{" "}
              </>
            ) : null}
            <strong>{records.length.toLocaleString()}</strong> record{records.length === 1 ? "" : "s"}
            {data.sources.length > 1 ? ` from ${data.sources.length} files` : ""}
            {issueCount ? (
              <>
                {", "}
                <span className="ex-problem">
                  {issueCount.toLocaleString()} with problems against {issueCount === 1 ? "its" : "their"} schemas
                </span>
              </>
            ) : (
              ", every one valid against its schemas"
            )}
            {mediaUrls.size ? `, and ${mediaUrls.size} image${mediaUrls.size === 1 ? "" : "s"} or clip${mediaUrls.size === 1 ? "" : "s"}` : ""}.
            {indexError && <span className="ex-problem"> The agent can't read this day: {indexError}</span>}
          </p>
          {data.days.length > 1 && (
            <label className="ex-day">
              Day{" "}
              <select value={data.day} onChange={(e) => pickDay(e.target.value)} disabled={!!busy}>
                {data.days.map((d) => (
                  <option key={d.key} value={d.key}>
                    {d.store}, {d.date} ({d.records.toLocaleString()} record{d.records === 1 ? "" : "s"})
                  </option>
                ))}
              </select>
            </label>
          )}
          {(data.problems.length > 0 || data.unread.length > 0) && (
            <details className="ex-notread" open>
              <summary>
                Not read or left out: {data.unread.reduce((n, u) => n + u.count, 0).toLocaleString()}
                {data.problems.length ? `, and ${data.problems.length} problem${data.problems.length === 1 ? "" : "s"} with files` : ""}
              </summary>
              <ul>
                {data.problems.map((p) => (
                  <li key={p} className="ex-problem">
                    {p}
                  </li>
                ))}
                {data.unread.map((u) => (
                  <li key={`${u.reason}${u.message}`}>
                    <strong>{REASON_LABEL[u.reason]}</strong> ({u.count.toLocaleString()}): {u.message}
                    {u.ids?.some((id) => byId.has(id)) && (
                      <>
                        {" "}
                        <button type="button" className="link" aria-pressed={only?.label === u.reason} onClick={() => showOnly(u.reason, u.ids!)}>
                          {only?.label === u.reason ? "Show all records" : "List them"}
                        </button>
                      </>
                    )}
                    {u.samples?.length ? (
                      <ul className="ex-samples">
                        {u.samples.map((s) => (
                          <li key={s}>
                            <code>{s}</code>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {data.notes.length > 0 && (
            <details>
              <summary>
                {data.notes.length} note{data.notes.length === 1 ? "" : "s"}
              </summary>
              <ul>
                {data.notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </details>
          )}
        </section>
      )}

      {data && (
        <div className="ex-body">
          <section className="ex-list" aria-label="Records">
            <div className="ex-filters" role="group" aria-label="Record types">
              {counts.map(([type, n]) => (
                <button type="button" key={type} className="ex-chip" aria-pressed={types.has(type)} onClick={() => toggle(type)}>
                  {typeName(type)} <span>{n.toLocaleString()}</span>
                </button>
              ))}
              {issueCount > 0 && (
                <button type="button" className="ex-chip ex-chip-problem" aria-pressed={only?.label === "problems"} onClick={() => showOnly("problems", data.issues.keys())}>
                  With problems <span>{issueCount.toLocaleString()}</span>
                </button>
              )}
              {unreadRecords.length > 0 && (
                <button type="button" className="ex-chip ex-chip-problem" aria-pressed={only?.label === "left-out"} onClick={() => showOnly("left-out", leftOut.keys())}>
                  Left out by the agent <span>{leftOut.size.toLocaleString()}</span>
                </button>
              )}
            </div>
            <input
              type="search"
              className="ex-search"
              placeholder="Find by id, subject, source or location"
              aria-label="Find records"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setShown(PAGE);
              }}
            />
            <p className="muted ex-count" aria-live="polite">
              {filtered.length === records.length ? `All ${records.length.toLocaleString()} records, oldest first` : `${filtered.length.toLocaleString()} of ${records.length.toLocaleString()} records`}
            </p>
            <ol className="ex-rows">
              {filtered.slice(0, shown).map((r) => (
                <li key={r.id}>
                  <button type="button" className="ex-row" aria-current={r.id === selectedId ? "true" : undefined} onClick={() => inspect(r.id)}>
                    <span className="ex-time">{r.time.slice(11, 19)}</span>
                    <span className="ex-type">
                      {typeName(r.type)}
                      {data.issues.has(r.id) && (
                        <span className="ex-flag" title="Has problems against its schemas" aria-label="has problems">
                          {" "}
                          ⚠
                        </span>
                      )}
                      {leftOut.has(r.id) && (
                        <span className="ex-flag" title={leftOut.get(r.id)} aria-label="left out by the agent">
                          {" "}
                          ⊘
                        </span>
                      )}
                    </span>
                    <span className="ex-what">{describe(r)}</span>
                    <code className="ex-id">{r.id}</code>
                  </button>
                </li>
              ))}
            </ol>
            {filtered.length > shown && (
              <button type="button" className="ex-more" onClick={() => setShown((n) => n + PAGE)}>
                Show {Math.min(PAGE, filtered.length - shown)} more
              </button>
            )}
          </section>

          <section className="ex-side" aria-label="Inspect and ask">
            <div className="ex-tabs" role="tablist">
              <button type="button" role="tab" aria-selected={panel === "record"} onClick={() => setPanel("record")}>
                Record
              </button>
              <button type="button" role="tab" aria-selected={panel === "ask"} onClick={() => setPanel("ask")}>
                Ask the store
              </button>
            </div>
            {panel === "record" &&
              (!selected ? (
                <p className="muted ex-empty">Pick a record from the list to see what it says, field by field and as JSON, and any problems with it.</p>
              ) : (
                <>
                  <RecordIssues problems={data.issues.get(selected.id)} leftOut={leftOut.get(selected.id)} />
                  {day && !leftOut.has(selected.id) && !data.other.includes(selected) ? (
                    <InspectorBoundary record={selected}>
                      <Inspector key={selected.id} day={day} record={selected} onInspect={inspect} following={false} t={t} mediaFor={mediaFor} />
                    </InspectorBoundary>
                  ) : (
                    <RawRecord record={selected} />
                  )}
                </>
              ))}
            {panel === "ask" &&
              (day ? (
                <div className="ex-ask">
                  <label className="ex-asof">
                    <span>
                      The store as of <strong>{clock(t)}</strong>
                    </span>
                    <input type="range" min={0} max={24 * 3600 - 60} step={60} value={t} onChange={(e) => setT(Number(e.target.value))} />
                    <span className="muted">The records agent reads only the records that arrived by then, and assumes nothing about the store they don't say. A task you approve is added to the records as a Task.</span>
                  </label>
                  <AssistantPanel
                    day={day}
                    t={t}
                    onInspect={inspect}
                    entries={chat}
                    setEntries={setChat}
                    onApprove={approve}
                    // The records agent knows only the loaded records: no district of other stores is simulated.
                    loadPeers={noPeers}
                    agent="records"
                    questions={recordsQuestions(new Set(counts.map(([type]) => type)))}
                    looker={looker}
                  />
                </div>
              ) : (
                <p className="muted ex-empty">{indexError ? "The agent can't read these records (see the problem above)." : "To ask the store, load a StoreLayout record with the records, such as the store-layout.json in the same day folder."}</p>
              ))}
          </section>
        </div>
      )}
    </main>
  );
}
