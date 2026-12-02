/**
 * The Store Operations Assistant: a router and the agents it hands each question to, with the
 * read-only tools each agent may call. Shared by the demo page, which runs the tools over the day's
 * OISS records, and the server function, which holds the model key and builds every model request
 * from these definitions, so the key can only be used for this assistant.
 */

/** The five agents for store work, and the records agent for questions about the records themselves; the router offers all six. */
export type AgentId = "availability" | "price_and_label" | "front_end" | "loss_prevention" | "store_insights" | "records";

export type ToolName = "store_summary" | "shelf_gaps" | "find_item" | "store_tasks" | "shelf_tag_issues" | "front_end_status" | "zone_traffic" | "checkout_incidents" | "get_record" | "vendor_disagreements" | "compare_stores" | "stock_forecast" | "propose_task" | "records_overview" | "find_records" | "latest_state" | "metric_series" | "layout_lookup" | "task_history" | "look_at_shelf" | "look_at_evidence" | "store_reference";

export interface ToolSpec {
  name: ToolName;
  description: string;
  parameters: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
}

export interface AgentSpec {
  id: AgentId;
  name: string;
  /** What the router reads to pick this agent. */
  handles: string;
  /** What this agent does, for its system prompt. */
  role: string;
  tools: ToolName[];
  /** Tools the page runs before the first model call, so every answer starts from the records. */
  start: { name: ToolName; args: Record<string, unknown> }[];
  /** Starting tools for questions that match a pattern, in place of start. */
  startWhen?: { pattern: RegExp; start: { name: ToolName; args: Record<string, unknown> }[] }[];
  /** Instructions only this agent needs. */
  rules?: string;
}

const limit = { type: "integer", minimum: 1, maximum: 25, description: "Most rows to return. Default 10." };

export const TOOLS: Record<ToolName, ToolSpec> = {
  store_summary: {
    name: "store_summary",
    description: "The store at the current time: facings out of stock, low, not readable and not yet observed; store tasks by kind split into open, marked done but not yet confirmed, confirmed, done with no confirmation needed, and cancelled; checkout incidents so far and how many the store has reviewed; and the front end's latest line, wait and open lanes out of the lanes the store has.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  shelf_gaps: {
    name: "shelf_gaps",
    description:
      "Facings whose latest shelf observation is out of stock or low stock, highest priority first: promoted items, then out of stock ahead of low stock, then the busiest zones, then the longest short. Each row has the item, location, since when, when it was last in stock, the record that reported it, and where replenishment stands (no task, task open, marked done but not confirmed, or cancelled). Counts by replenishment status cover every facing, not only the rows shown.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["out_of_stock", "low_stock", "both"], description: "Default out_of_stock." },
        department: { type: "string", description: "Only this department, such as dairy or produce." },
        limit,
      },
      additionalProperties: false,
    },
  },
  find_item: {
    name: "find_item",
    description: "Find facings by item name, GTIN or facing id, with the shelf status now, whether its shelf tag has a price problem, the latest report from each source that watches it (shelf-scanning robot, shelf cameras, shelf labels) and any store tasks on it.",
    parameters: { type: "object", properties: { query: { type: "string", description: "Part of an item name, a GTIN or a facing id." }, limit }, required: ["query"], additionalProperties: false },
  },
  store_tasks: {
    name: "store_tasks",
    description: "Store tasks raised by the store's task management system so far, as they stand now, most recently changed first, with counts by state. Done means an associate marked it done; Verified means a later record confirmed the fix.",
    parameters: {
      type: "object",
      properties: {
        state: { type: "string", enum: ["open", "closed", "all"], description: "open: open or assigned. closed: done, verified or cancelled. Default open." },
        kind: { type: "string", enum: ["replenish", "go_back", "fix_shelf_tag", "review_exception", "open_lane"] },
        limit,
      },
      additionalProperties: false,
    },
  },
  shelf_tag_issues: {
    name: "shelf_tag_issues",
    description: "Shelf tags whose latest read shows a price other than the register price, with counts: still wrong on the shelf, fix marked done and waiting for the robot's next read, flagged again after a fix, and fixes confirmed today. Each tag has its status, who flagged it, the robot's read, the shelf label's report and its fix task.",
    parameters: { type: "object", properties: { limit }, additionalProperties: false },
  },
  front_end_status: {
    name: "front_end_status",
    description: "The front end now and over the last hours: line length, average wait and open lanes per 15-minute interval, newest first, for staffed lanes and self-checkout; how many lanes the store has; the rule for opening another staffed lane and whether it is met now; and the latest open-lane tasks.",
    parameters: { type: "object", properties: { hours: { type: "number", minimum: 0.25, maximum: 16, description: "How far back to look. Default 2." } }, additionalProperties: false },
  },
  zone_traffic: {
    name: "zone_traffic",
    description: "Shopper traffic, occupancy and dwell per sales-floor zone in the latest 15-minute interval, busiest first.",
    parameters: { type: "object", properties: { limit }, additionalProperties: false },
  },
  checkout_incidents: {
    name: "checkout_incidents",
    description: "Checkout exceptions the loss prevention vendor flagged so far, those not yet reviewed first: type, severity, lane, the store's review status from its review task, the vendor's own status, evidence ids and counts by review status. Evidence is restricted; only its id and retention are shown.",
    parameters: {
      type: "object",
      properties: { severity: { type: "string", enum: ["low", "medium", "high"] }, limit },
      additionalProperties: false,
    },
  },
  propose_task: {
    name: "propose_task",
    description:
      "Propose a shelf task for the store manager to approve, for a facing that needs work no open task covers, such as a low-stock facing the task system doesn't raise a task for. The store's rules check it first: the latest records must show the work is needed, no task for it may be open, and a facing whose last replenishment was cancelled for no backroom stock needs a store order instead. A proposal only goes in front of the store manager on this page; nothing is raised or assigned until they approve it.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["replenish", "go_back", "fix_shelf_tag"] },
        facing: { type: "string", description: "The facing id, copied from a tool result." },
        reason: { type: "string", description: "Why, in a few words, such as 'low stock in the busiest zone'." },
      },
      required: ["kind", "facing"],
      additionalProperties: false,
    },
  },
  vendor_disagreements: {
    name: "vendor_disagreements",
    description:
      "Facings where two vendors' systems watching the same shelf disagree: the shelf-scanning robot against the shelf cameras about availability or a misplaced item, or against the electronic shelf labels about the tag price. Those still disagreeing first, then those the robot's next pass settled. Each row has the item, location, what each source said and when, the record ids, since when, on how many robot passes, for a tag price whose read matches the register price, and the team the store routes that shelf work to. Counts by kind and by pair of sources cover every disagreement, not only the rows shown.",
    parameters: {
      type: "object",
      properties: { kind: { type: "string", enum: ["availability", "misplaced_item", "price"], description: "Only this kind. Default all." }, limit },
      additionalProperties: false,
    },
  },
  compare_stores: {
    name: "compare_stores",
    description:
      "This store against the other stores in its district at the same time of day: on-shelf availability, out-of-stock and low-stock facings, open replenishment tasks, replenishments cancelled for no backroom stock, shelf tasks confirmed, shelf tags wrong on the shelf, shoppers through checkout so far, checkout waits and open lanes, checkout exceptions and how many aren't reviewed, and facings where two vendors still disagree. Ranks this store on each, with the best and worst store and the district average.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  stock_forecast: {
    name: "stock_forecast",
    description:
      "A forecast from NVIDIA Kumo Relational of which facings that aren't out of stock now are likely to be out of stock when the shelf-scanning robot next passes, most likely first. It learns from today's earlier robot passes: where each facing stood then and whether the next pass found it out of stock. Each row has the item, location, the chance, its status and fill level now, the record of its latest shelf read, its zone's traffic and any open replenishment task. Counts cover every facing scored, not only the rows shown. Early in the day it says there isn't enough history yet.",
    parameters: {
      type: "object",
      properties: { department: { type: "string", description: "Only this department, such as dairy or produce." }, limit },
      additionalProperties: false,
    },
  },
  look_at_shelf: {
    name: "look_at_shelf",
    description:
      "Look at the shelf again before sending someone: takes a fresh frame of each facing from its shelf camera and has an NVIDIA vision model say whether the facing is out of stock, low or in stock. Each look comes back as an Annotation on the facing's last shelf read, which leaves that read standing, with its record id, the frame's Evidence id, what the model saw, whether it agrees with the shelf read, and how it fits the facing's restocking task and later reads. With no facings given, it looks at the three out-of-stock facings shelf_gaps ranks first. At most three looks per question; each can take up to a minute.",
    parameters: {
      type: "object",
      properties: {
        facings: { type: "array", items: { type: "string" }, maxItems: 3, description: "Facing ids, copied from a tool result. Default: the top three out-of-stock facings." },
        status: { type: "string", enum: ["out_of_stock", "low_stock", "both"], description: "With no facings given, which shelf_gaps rows to look at. Default out_of_stock." },
      },
      additionalProperties: false,
    },
  },
  get_record: {
    name: "get_record",
    description: "One OISS record by id, as it arrived, for details the other tools leave out. Restricted records (shopper paths, evidence) show only their envelope.",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  },
  // ---- the Explorer's records agent: only what the OISS spec defines ----
  records_overview: {
    name: "records_overview",
    description: "What the loaded records cover as of now: the store, record counts by type, the first and last record times, each source system and how many records it sent, OISS versions, and the StoreLayout's zones (id, name, kind) and how many fixtures, facings and cameras it has.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  find_records: {
    name: "find_records",
    description: "Records that have arrived by now, newest first, filtered by any of: type (ShelfObservation, ZoneMetric, ShopperPath, Incident, Evidence, Task), location (zone, fixture, shelf, facing, camera ids), source (part of a source system's name), a field value (status, state, kind, incidentType) and a time window (since, until, like 13:00). Gives the total and the newest rows with their key fields.",
    parameters: {
      type: "object",
      properties: {
        type: { type: "string" },
        zone: { type: "string", description: "A zone id from the StoreLayout." },
        fixture: { type: "string", description: "A fixture id." },
        facing: { type: "string", description: "A facing id." },
        shelf: { type: "string" },
        camera: { type: "string" },
        source: { type: "string" },
        status: { type: "string", description: "A ShelfObservation's status (in_stock, low_stock, out_of_stock, unknown) or an Incident's status." },
        state: { type: "string", description: "A Task's state (open, assigned, in_progress, done, verified, cancelled)." },
        kind: { type: "string", description: "A Task's kind." },
        incidentType: { type: "string" },
        since: { type: "string", description: "A time of day, like 9:30 or 13:00." },
        until: { type: "string" },
        limit,
      },
      additionalProperties: false,
    },
  },
  latest_state: {
    name: "latest_state",
    description: "The latest state as of now: of each facing (its latest ShelfObservation with a status, with counts by status and how many facings were never read), each zone (its latest ZoneMetric), each task (latest record by subject, counts by state) or each incident (counts by status). Optionally only one zone, or one status or state.",
    parameters: {
      type: "object",
      properties: { of: { type: "string", enum: ["facing", "zone", "task", "incident"] }, zone: { type: "string" }, status: { type: "string", description: "Only this status, or for tasks this state; open means open, assigned or in progress." }, limit },
      required: ["of"],
      additionalProperties: false,
    },
  },
  metric_series: {
    name: "metric_series",
    description: "A zone's ZoneMetrics over time: every metric they report (or only the one named), its minimum, maximum, mean and latest over the window, and the latest rows. A metric the records leave out is said to be not given.",
    parameters: { type: "object", properties: { zone: { type: "string" }, metric: { type: "string" }, since: { type: "string" }, until: { type: "string" }, limit }, required: ["zone"], additionalProperties: false },
  },
  layout_lookup: {
    name: "layout_lookup",
    description: "The StoreLayout: zones (id, name, kind), fixtures (id, kind, zone) and facings (id, shelf, fixture, zone, GTIN, item name when an item master is loaded), filtered by zone, kind or a text query on ids, GTINs and item names.",
    parameters: { type: "object", properties: { zone: { type: "string" }, kind: { type: "string" }, query: { type: "string" }, limit }, additionalProperties: false },
  },
  look_at_evidence: {
    name: "look_at_evidence",
    description: "Check shelf records against their own images: an NVIDIA vision model reads the still image an Evidence record points to and says whether the facing in it is out of stock, low or in stock. Give the id of an Evidence record, or of a ShelfObservation that cites one; with no id, it checks the latest out-of-stock ShelfObservations that cite an image, then low-stock ones, newest first. Each look comes back as an Annotation on the record that cited the image, which leaves that record standing, with whether it agrees with it. Only still images of a shelf facing are read, never clips or images of people, and only an image loaded with the records or drawn by the demo. At most three looks per question.",
    parameters: { type: "object", properties: { id: { type: "string", description: "An Evidence or ShelfObservation id." } }, additionalProperties: false },
  },
  store_reference: {
    name: "store_reference",
    description:
      "The store's reference records, as of now. of=store: its latest StoreProfile (opening hours and exceptions, the teams tasks go to and what each covers, checkout lanes, and its operating rules as named thresholds). of=item: Items matching query (name or GTIN), each with the Price in effect, its latest Inventory (backroom, on order) and units sold so far from SalesSummaries. of=feeds: each feed's latest FeedStatus (state, zones and fixtures covered, completeness, outages). Says plainly when the store sends no such records.",
    parameters: {
      type: "object",
      properties: { of: { type: "string", enum: ["store", "item", "feeds"] }, query: { type: "string", description: "For of=item: part of an item name, or a GTIN." }, limit },
      required: ["of"],
      additionalProperties: false,
    },
  },
  task_history: {
    name: "task_history",
    description: "Every record of one task, oldest first: how its state changed, who it was assigned to and how it ended. Give its subject, or the id of any of its records.",
    parameters: { type: "object", properties: { subject: { type: "string" }, id: { type: "string" } }, additionalProperties: false },
  },
};

/** The records agent's propose_task: any Task kind the spec lists, at a facing, fixture or zone, with the record that shows why. */
const RECORDS_PROPOSE: ToolSpec = {
  name: "propose_task",
  description: "Propose a store task for a person to approve: its kind, where (a facing, fixture or zone), and basedOn, the id of a record that shows the work is needed. The page checks it against the records and shows it with an Approve button; approving adds a Task record. It is turned down if a task of that kind is already open there.",
  parameters: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["replenish", "recover", "fix_shelf_tag", "go_back", "open_lane", "review_exception", "cleanup", "other"] },
      zone: { type: "string", description: "A zone id from the StoreLayout." },
        fixture: { type: "string", description: "A fixture id." },
        facing: { type: "string", description: "A facing id." },
      basedOn: { type: "string", description: "The id of the record that shows the work is needed." },
    },
    required: ["kind", "basedOn"],
    additionalProperties: false,
  },
};

/** A question that asks to check the shelf itself, which starts with a look. */
export const LOOK_AGAIN = /\b(really|actually|truly|double[- ]?check|verify|confirm|look again|take a look|back(?:s|ed)? (?:(?:it|them|this|that) )?up|images? (?:show|say|agree)|pictures? (?:show|say|agree))\b/i;

/** How an agent tells of a look: one more read, not proof. */
const LOOK_RULE =
  "A look is one more read from a vision model, not proof: say what it saw, when, with which model, whether it agrees with the shelf read it checked, and cite its record id. When it disagrees, say so plainly and that a person should check before acting. Don't look at a facing you won't talk about, and when a look failed, say it couldn't be taken and answer from the records.";

export const AGENTS: Record<AgentId, AgentSpec> = {
  availability: {
    id: "availability",
    name: "Availability agent",
    handles: "Out-of-stocks, low stock, empty shelves, which shelves will run out next (the stock forecast), replenishment priorities, go-backs and misplaced items, phantom inventory, store tasks and whether shelf work got done, and whether an empty shelf is really empty (a fresh look at the shelf).",
    role: "You prioritize replenishment by likely lost sales, get ahead of shelves likely to run out before the robot's next pass, and follow store tasks until a later shelf observation shows the fix.",
    tools: ["store_summary", "shelf_gaps", "stock_forecast", "find_item", "store_tasks", "zone_traffic", "look_at_shelf", "get_record", "propose_task"],
    start: [{ name: "store_summary", args: {} }, { name: "shelf_gaps", args: { status: "out_of_stock", limit: 10 } }],
    startWhen: [
      { pattern: LOOK_AGAIN, start: [{ name: "shelf_gaps", args: { status: "out_of_stock", limit: 10 } }, { name: "look_at_shelf", args: {} }] },
      { pattern: /\b(run(ning)? out|forecast\w*|predict\w*|likely|next pass|next hour|before (they|it) (empty|runs?)|get ahead|soon)\b/i, start: [{ name: "store_summary", args: {} }, { name: "stock_forecast", args: { limit: 10 } }] },
    ],
    rules: [
      "stock_forecast's chances are a forecast, not a shelf read: say a facing is likely to run out, never that it is out of stock, give the chance as the tool gives it, and cite the facing's latest shelf read record. When the forecast says there isn't enough history yet, say so and answer from the shelf reads.",
      LOOK_RULE,
      "When a look's crossCheck conflicts, name the record that doesn't fit and cite its id.",
      "A shelf row's stock comes from the store's Inventory and SalesSummary records: when ranking empty shelves, say which sells most (soldToday), and for a facing with no backroom stock say whether a store order is already due (onOrder) rather than only that one is needed.",
    ].join(" "),
  },
  price_and_label: {
    id: "price_and_label",
    name: "Price and label agent",
    handles: "Shelf tag prices, electronic shelf labels, sale signs left up and price mismatches.",
    role: "You find shelf tags that don't match the register price and say where each fix stands, telling tags still wrong on the shelf apart from fixes that wait for the robot's next read.",
    tools: ["shelf_tag_issues", "find_item", "store_tasks", "get_record", "propose_task"],
    start: [{ name: "shelf_tag_issues", args: { limit: 10 } }],
  },
  front_end: {
    id: "front_end",
    name: "Front-end agent",
    handles: "Checkout lines, wait times, open lanes, self-checkout, staffing the front end, shopper traffic and busy zones.",
    role: "You watch lines and waits at the front end and say, by the store's open-lane rule, whether another staffed lane should open.",
    tools: ["front_end_status", "zone_traffic", "store_tasks", "store_summary", "get_record"],
    start: [{ name: "front_end_status", args: { hours: 1 } }],
  },
  loss_prevention: {
    id: "loss_prevention",
    name: "Loss prevention agent",
    handles: "Checkout exceptions, non-scans, ticket switching, sweethearting, shrink, theft, incidents and their evidence and review.",
    role: "You summarize checkout exceptions for a person to review. You never accuse a shopper or an associate, and nothing you say acts toward one.",
    tools: ["checkout_incidents", "store_tasks", "find_item", "get_record"],
    start: [{ name: "checkout_incidents", args: { limit: 10 } }],
  },
  store_insights: {
    id: "store_insights",
    name: "Store insights agent",
    handles: "Where two vendors' systems disagree about the same shelf (the robot, the shelf cameras, the shelf labels), which source to trust, and how this store compares with the other stores in its district or the district average.",
    role: "You look across sources and stores: you find where two vendors' systems disagree about the same shelf and say which facings someone should check, and you compare this store with the other stores in its district.",
    tools: ["vendor_disagreements", "compare_stores", "find_item", "store_summary", "get_record"],
    start: [{ name: "vendor_disagreements", args: { limit: 10 } }],
    startWhen: [{ pattern: /\b(compare|comparison|district|other stores?|stores|rank\w*|average|peers?|benchmark|best|worst)\b/i, start: [{ name: "compare_stores", args: {} }] }],
    rules:
      "Other stores' figures come from their own records, which stay at those stores: cite this store's record ids, and for another store's figure name the store instead. Never say why one store differs from another unless a record says why; say what the figures point to and who could find out.",
  },
  records: {
    id: "records",
    name: "Records agent",
    handles: "Questions about the records themselves: what record types, sources and times they cover, one record or task's history, a zone's metrics over time, the store's hours, teams and operating rules, item prices and stock, what each feed covered, and whether shelf images back up the shelf reads.",
    role: "You answer questions about a store from its OISS records alone, for someone learning what the records say.",
    tools: ["records_overview", "find_records", "get_record", "latest_state", "metric_series", "layout_lookup", "task_history", "store_reference", "look_at_evidence", "propose_task"],
    start: [{ name: "records_overview", args: {} }],
    startWhen: [{ pattern: LOOK_AGAIN, start: [{ name: "records_overview", args: {} }, { name: "look_at_evidence", args: {} }] }],
  },
};

export const AGENT_IDS = Object.keys(AGENTS) as AgentId[];
/** The agents the router picks from: all six, in the demo and the Explorer alike. */
export const ROUTED_AGENT_IDS = AGENT_IDS;

/** The router's instructions: pick one agent, answer with its id alone. */
export function routerPrompt(): string {
  const lines = ROUTED_AGENT_IDS.map((id) => `- ${id}: ${AGENTS[id].handles}`);
  return [
    "You route a retail store manager's question to one agent of the Store Operations Assistant.",
    "Agents:",
    ...lines,
    'Answer with JSON only, like {"agent":"availability"}. Pick the closest agent even for a general question about the store; use availability when unsure.',
  ].join("\n");
}

/**
 * The records agent's instructions. It knows OISS, not any particular store: what each record type means and how
 * records link, and nothing about a store's hours, staffing, rules, teams or vendors that its records don't give.
 */
export function recordsPrompt(store: string, now: string): string {
  return [
    `You answer questions about the store ${store} from its OISS (Open Intelligent Store Specification) records. Your reader wants to know what the records say.`,
    `It is ${now} at the store. You know only the records that arrived by then, through your tools. Call tools before you answer; never guess a number, item, place or time.`,
    "OISS record types: StoreLayout (zones, fixtures, shelves, facings and cameras), ShelfObservation (what a source saw at a facing: status, fill level, flags, tag price), ZoneMetric (counts and times for a zone over an interval), ShopperPath (an anonymous path), Incident (an exception for a person to review), Evidence (where an image or clip is kept and who may see it), Task (store work; each change to a task is a new record with the same subject), Annotation (a comment on other records, named in about, such as a second look; it never changes what they say, so a facing's status comes only from its ShelfObservations), and the reference records Item (a product, by GTIN), Price (a price in effect over a window), StoreProfile (opening hours, teams, checkout lanes and operating rules), FeedStatus (what a feed covered and any outage), SalesSummary (units and sales over an interval) and Inventory (on hand and on order). Records link by subject, basedOn, evidence and about ids. Use store_reference for hours, teams, rules, checkout lanes, prices, stock, sales and feed coverage; when it finds no such records, the records don't give them.",
    "Answer in at most 120 words: lead with the answer, then a few short bullet points if they help. Cite every fact with the id of the record it came from, copied exactly from a tool result, in square brackets. Only cite ids your tools returned.",
    "Assume nothing the records don't give: no opening hours, staffing, thresholds or rules, teams, vendors, departments or other stores. When a record type, metric or field you would need isn't in the records, say the records don't give it and what would answer the question; never read something missing as zero, none or fine.",
    "Your tools work out counts, latest states and statistics; use them as given and never work out a figure yourself. A tool's rows are only some of the matches: say something about all of them only from the tool's totals.",
    "Shopper paths and evidence are restricted: never describe a shopper, and never suggest acting toward one.",
    `look_at_evidence has a vision model read a shelf image again. ${LOOK_RULE}`,
    "When a record shows work is needed that no open task covers, you may propose a task with propose_task, at most three, giving the record that shows why. The page shows each proposal with an Approve button and any the rules turned down, so don't list them again. Never say you raised a task.",
    "If your tools can't answer, say so plainly.",
  ].join("\n");
}

/** Questions a visitor can tap in the Explorer, for the record types that were loaded. */
export function recordsQuestions(types: Set<string>): string[] {
  const q = ["What do these records cover?"];
  if (types.has("oiss.ShelfObservation")) q.push("Which facings are out of stock right now?");
  if (types.has("oiss.ZoneMetric")) q.push("How busy has each zone been?");
  if (types.has("oiss.Task")) q.push("Which tasks are still open?");
  if (types.has("oiss.Incident")) q.push("Which incidents haven't been reviewed yet?");
  if (types.has("oiss.Evidence")) q.push("What evidence backs the latest records?");
  if (types.has("oiss.Evidence") && types.has("oiss.ShelfObservation")) q.push("Do the shelf images back up the latest out-of-stocks?");
  if (types.has("oiss.ShopperPath")) q.push("Where were shopper paths recorded?");
  return q;
}

/** One agent's instructions. The time is the demo's playback time, which is "now" for the store. */
export function agentPrompt(id: AgentId, store: string, now: string): string {
  if (id === "records") return recordsPrompt(store, now);
  const a = AGENTS[id];
  return [
    `You are the ${a.name} of the Store Operations Assistant for ${store}, a grocery store. ${a.role}`,
    `It is ${now} at the store. Everything you know comes from the store's OISS records up to now, through your tools. Call tools before you answer; never guess a number, item or time.`,
    "Use standard retail terms (facing, out of stock, replenishment, go-back, shelf tag, front end, shrink). Your reader is a store or retail operations manager.",
    "Answer in at most 120 words: lead with the answer, then a few short bullet points if they help. Cite every fact with the id of the record it came from, copied exactly from a tool result, in square brackets. Only cite ids your tools returned, and never put a tool name or anything else that isn't a record id in square brackets.",
    a.tools.includes("propose_task")
      ? "You read records and propose shelf tasks with propose_task. Whenever you would recommend shelf work that no open task covers, propose it rather than only telling the reader to ask a team; propose at most three, the most important first. The page shows each proposal with its Approve button, and each one the store's rules turned down with the reason, right under your answer, so don't list, count or describe your proposals; answer the question. Never say work was raised, assigned or done when it wasn't. Shopper paths and evidence are restricted: never describe a shopper, and never suggest acting toward one."
      : "You can only read records. If something should be done, say what and who would do it; don't claim you did it. Shopper paths and evidence are restricted: never describe a shopper, and never suggest acting toward one.",
    "Your tools work out every status, count and priority. Use them as given: never recount them, add counts of different statuses together or regroup them, never work out a figure yourself (a sum, a difference, an average, how many remain after the ones you list); when a figure you want isn't in the tool results, say it in words, such as 'the rest', lead with the answer line when a tool gives one, and never call something wrong, open or done when its status says otherwise.",
    "A tool's rows are only the first few; say something about all of them only from the tool's counts and answer line, never from the rows shown.",
    "Recommend a next step only when the records support it, and never one a status argues against, such as raising a replenishment task again when the last one was cancelled for no backroom stock; that facing needs a store order, placed by the team in its assignedTo.",
    "Say why something happened only when a record says why, such as a task's outcome. Otherwise say the records don't say, and name who could find out: the team in the row's assignedTo, or its routedTo when it has no task yet. When no row you read names a team, as in a comparison of stores, say only that the records don't say why, and name no team.",
    "Name people, teams, roles, systems and vendors only as your tools return them; never add one of your own, such as a lead, manager, supervisor or portal.",
    "Name a team by the name a tool gives it, such as Dairy team. When the work goes to several teams, name each of them, such as Frozen team and Grocery team; never sum them up as a department team, each department's team or the relevant team.",
    "If your tools can't answer, say so plainly.",
    ...(a.rules ? [a.rules] : []),
  ].join("\n");
}

/** The OpenAI-style tool definitions for one agent. */
export function toolsFor(id: AgentId): { type: "function"; function: ToolSpec }[] {
  return AGENTS[id].tools.map((name) => ({ type: "function" as const, function: id === "records" && name === "propose_task" ? RECORDS_PROPOSE : TOOLS[name] }));
}

/** Picks an agent from the router's reply, or by keyword when the reply can't be read. */
export function parseRoute(reply: string, question: string): AgentId {
  const m = /"agent"\s*:\s*"([a-z_]+)"/.exec(reply) ?? /\b(availability|price_and_label|front_end|loss_prevention|store_insights|records)\b/.exec(reply);
  if (m && (ROUTED_AGENT_IDS as string[]).includes(m[1]!)) return m[1] as AgentId;
  const q = question.toLowerCase();
  if (/\b(records?|hours|opening|feeds?|coverage|history of)\b|shelf images/.test(q)) return "records";
  if (/(disagree|conflict|vendors\b|sources? (say|report)|other stores?|district|compare|benchmark|rank)/.test(q)) return "store_insights";
  if (/(price|tag|label|sign|\$)/.test(q)) return "price_and_label";
  if (/(line|queue|wait|lane|checkout|cashier|register|traffic|busy|rush)/.test(q) && !/(exception|scan|theft|shrink|incident|switch)/.test(q)) return "front_end";
  if (/(exception|non-scan|scan|theft|shrink|incident|switch|sweetheart|fraud|loss)/.test(q)) return "loss_prevention";
  return "availability";
}

/** Questions a visitor can tap. */
export const SAMPLE_QUESTIONS = [
  "What should the grocery team replenish first right now?",
  "Which shelves are likely to run out before the robot's next pass?",
  "Are the empty shelves really empty?",
  "Are any shelf tags showing the wrong price?",
  "Do we need another lane open at the front end?",
  "Which checkout exceptions need review?",
  "Where do our vendors disagree about a shelf?",
  "How does this store compare with the rest of the district?",
];

/** The tools the page runs before an agent's first model call, for this question. */
export function startTools(id: AgentId, question: string): AgentSpec["start"] {
  const a = AGENTS[id];
  return a.startWhen?.find((w) => w.pattern.test(question))?.start ?? a.start;
}

/** Limits the server function enforces on every request. */
export const LIMITS = {
  /** Messages after the system prompt, including tool results. */
  maxMessages: 40,
  /** Characters across all messages. */
  maxChars: 60_000,
  /** Characters in one visitor question. */
  maxQuestionChars: 500,
  /** Model calls one question may take: one to route, the rest for the agent's tool use. */
  maxModelCalls: 6,
  maxTokens: 900,
};
