import { Component, useMemo, useRef, useState, type ReactNode } from "react";
import { AssistantPanel, type ChatEntry } from "./AssistantPanel.tsx";
import { recordsQuestions } from "./assistant/agents.ts";
import type { Proposal } from "./assistant/tools.ts";
import type { Approval } from "./approve.ts";
import { clock, indexDay, secondsOf, type IndexedDay } from "./day.ts";
import { summarize, typeName } from "./describe.ts";
import { approveInExplorer } from "./explorerApprove.ts";
import { fromDayFiles, readTexts, type ExplorerData, type LoadedText } from "./explorerLoad.ts";
import { Inspector } from "./Inspector.tsx";
import { loadGoldenDay } from "./load.ts";
import type { AnyRecord } from "./oiss.ts";

/**
 * The OISS Explorer: OISS records on their own, without the demo's simulation. Load the sample day, a day folder
 * of OISS records from any producer, or records pasted or dropped on their own; list them by type, find one,
 * inspect it field by field or as JSON, and ask the store about them, answered from the records alone.
 */

const PAGE = 200;
const noPeers = () => Promise.resolve([]);
const READABLE = /\.(json|jsonl|ndjson)$/i;
/** The record types in the order the spec lists them; any other type follows. */
const TYPE_ORDER = ["oiss.StoreLayout", "oiss.ShelfObservation", "oiss.ZoneMetric", "oiss.ShopperPath", "oiss.Incident", "oiss.Evidence", "oiss.Task"];

/** Every readable file in what was dropped: files, and folders read all the way down. */
async function droppedTexts(dt: DataTransfer): Promise<LoadedText[]> {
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
  return Promise.all(files.filter((f) => READABLE.test(f.name) && !f.name.split("/").pop()!.startsWith(".")).map(async (f) => ({ name: f.name, text: await f.file.text() })));
}

const pickedTexts = (list: FileList | null): Promise<LoadedText[]> =>
  Promise.all([...(list ?? [])].filter((f) => READABLE.test(f.name)).map(async (f) => ({ name: f.webkitRelativePath || f.name, text: await f.text() })));

/** The latest record's time, rounded up to the minute: when a loaded day's agents look by default. */
function latestT(day: IndexedDay, records: AnyRecord[]): number {
  const last = [...records].reverse().find((r) => r.type !== "oiss.StoreLayout") ?? records.at(-1);
  const t = last ? secondsOf(day, last.time) : day.close;
  return Math.min(24 * 3600 - 60, Math.max(0, Math.ceil(t / 60) * 60));
}

/** Shows a record's JSON if the record inspector can't show it, such as another store's record with fields the demo doesn't know. */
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

function Loader({ onLoad, busy }: { onLoad: (load: () => Promise<ExplorerData>, what: string) => void; busy: string | null }) {
  const [paste, setPaste] = useState("");
  const [dragging, setDragging] = useState(false);
  const folder = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const fromTexts = (texts: Promise<LoadedText[]>, what: string) => onLoad(async () => readTexts(await texts), what);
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
        fromTexts(droppedTexts(e.dataTransfer), "the dropped files");
      }}
    >
      <div className="ex-load-row">
        <button type="button" className="btn-primary" disabled={!!busy} onClick={() => onLoad(async () => fromDayFiles(await loadGoldenDay()), "the sample day")}>
          Load the sample day
        </button>
        <button type="button" disabled={!!busy} onClick={() => folder.current?.click()}>
          Open a day folder
        </button>
        <button type="button" disabled={!!busy} onClick={() => files.current?.click()}>
          Open files
        </button>
        <span className="muted">or drop a folder or files here. Nothing is uploaded: the records stay in this browser.</span>
        <input ref={folder} type="file" hidden multiple {...{ webkitdirectory: "" }} onChange={(e) => fromTexts(pickedTexts(e.target.files), "the folder")} />
        <input ref={files} type="file" hidden multiple accept=".json,.jsonl,.ndjson" onChange={(e) => fromTexts(pickedTexts(e.target.files), "the files")} />
      </div>
      <details className="ex-paste">
        <summary>Paste records</summary>
        <label htmlFor="ex-paste-text">One record as JSON, a JSON array of records, or JSON Lines (one record per line). Include the StoreLayout to ask the store.</label>
        <textarea id="ex-paste-text" rows={6} value={paste} onChange={(e) => setPaste(e.target.value)} spellCheck={false} placeholder='{"specversion": "1.0", "id": "…", "type": "oiss.ZoneMetric", …}' />
        <button type="button" disabled={!!busy || !paste.trim()} onClick={() => fromTexts(Promise.resolve([{ name: "pasted", text: paste }]), "the pasted records")}>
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

export function Explorer() {
  const [data, setData] = useState<ExplorerData | null>(null);
  const [day, setDay] = useState<IndexedDay | null>(null);
  const [indexError, setIndexError] = useState<string>();
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string>();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [panel, setPanel] = useState<"record" | "ask">("record");
  const [types, setTypes] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [chat, setChat] = useState<ChatEntry[]>([]);
  const [t, setT] = useState(0);

  const use = (next: ExplorerData) => {
    setData(next);
    setChat([]);
    setSelectedId(null);
    setTypes(new Set());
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

  const load = (read: () => Promise<ExplorerData>, what: string) => {
    setBusy(what);
    setFailure(undefined);
    read()
      .then((next) => (next.records.length ? use(next) : setFailure(`No OISS records were found in ${what}.${next.notes.length ? ` ${next.notes.join(" ")}` : ""}`)))
      .catch((err) => setFailure(`Couldn't read ${what}: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => setBusy(null));
  };

  // An approved proposal adds the Task record the store's task system would raise, and opens it.
  const approve = async (p: Proposal): Promise<Approval> => {
    if (!day || !data?.files) return { state: "rejected", reason: "There is no store loaded.", at: t };
    const { record, result } = approveInExplorer(day, t, p);
    if (record) {
      const files = { ...data.files, records: { ...data.files.records, tasks: [...(data.files.records.tasks ?? []), record] } };
      setData({ ...data, files, records: [...data.records, record] });
      setDay(indexDay(files));
      setSelectedId(record.id);
    }
    return result;
  };

  const records = data?.records ?? [];
  const byId = useMemo(() => new Map(records.map((r) => [r.id, r])), [records]);
  const counts = useMemo(() => {
    const c = new Map<string, number>();
    for (const r of records) c.set(r.type, (c.get(r.type) ?? 0) + 1);
    return [...c].sort((a, b) => (TYPE_ORDER.indexOf(a[0]) + 1 || 99) - (TYPE_ORDER.indexOf(b[0]) + 1 || 99) || a[0].localeCompare(b[0]));
  }, [records]);
  const haystack = useMemo(() => records.map((r) => `${r.id} ${r.type} ${r.subject ?? ""} ${r.source} ${JSON.stringify((r.data as { location?: unknown }).location ?? "")}`.toLowerCase()), [records]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return records.filter((r, i) => (!types.size || types.has(r.type)) && (!q || haystack[i]!.includes(q)));
  }, [records, haystack, types, query]);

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
  const describe = (r: AnyRecord) => {
    if (!day || data?.other.includes(r)) return r.subject ?? "";
    try {
      return summarize(day, r);
    } catch {
      return r.subject ?? "";
    }
  };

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
            {data.sources.length > 1 ? ` from ${data.sources.length} files` : ""}.
            {indexError && <span className="ex-problem"> The agents can't read this day: {indexError}</span>}
          </p>
          {(data.problems.length > 0 || data.notes.length > 0) && (
            <details open={data.problems.length > 0}>
              <summary>
                {data.problems.length ? `${data.problems.length} problem${data.problems.length === 1 ? "" : "s"}` : ""}
                {data.problems.length && data.notes.length ? " and " : ""}
                {data.notes.length ? `${data.notes.length} note${data.notes.length === 1 ? "" : "s"}` : ""}
              </summary>
              <ul>
                {data.problems.map((p) => (
                  <li key={p} className="ex-problem">
                    {p}
                  </li>
                ))}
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
                    <span className="ex-type">{typeName(r.type)}</span>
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
                <p className="muted ex-empty">Pick a record from the list to see what it says, field by field and as JSON.</p>
              ) : day && !data.other.includes(selected) ? (
                <InspectorBoundary record={selected}>
                  <Inspector key={selected.id} day={day} record={selected} onInspect={inspect} following={false} t={t} />
                </InspectorBoundary>
              ) : (
                <RawRecord record={selected} />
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
                  />
                </div>
              ) : (
                <p className="muted ex-empty">{indexError ? "The agents can't read these records (see the problem above)." : "To ask the store, load a StoreLayout record with the records, such as the store-layout.json in the same day folder."}</p>
              ))}
          </section>
        </div>
      )}
    </main>
  );
}
