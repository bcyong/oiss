# Changelog

Every OISS version, newest first, and everything it changed: record types, fields, vocabularies, rules and schema files. Each entry starts with how the version relates to the one before it, so a team can tell from the entry alone whether an upgrade needs work on their side, then what producers and readers have to do.

The rules behind the compatibility statements are in [spec/versioning.md](spec/versioning.md), and every version's schemas are listed in [schemas/versions.json](schemas/versions.json). Fixes to the spec text that change no rule, such as wording, examples or typos, are made in place and aren't listed here.

## 0.3

Released December 1, 2026. Schemas: [schemas/v0.3](schemas/v0.3), tag `v0.3`. Current.

**Compatibility with 0.2:** additive, a minor change. Every 0.2 record's `data` is also valid under 0.3; only `oissversion` and `dataschema` change. A 0.2 record stays valid as a 0.2 record, and a store may hold both. A reader built for 0.2 skips the seven new record types, as it skips any record type it doesn't know.

**Upgrading:**

- **Producers:** set `oissversion` to `0.3` and `dataschema` to the v0.3 address, and add `provenance.sourceKind` to every record. Nothing else has to change. A producer of what happened in a store may also send Annotations, and a retailer's own systems may send the reference records.
- **Readers:** read the new types, or keep skipping them. A reader that reads Annotations MUST NOT take one as a new state of what it comments on (below). A reader that compares sources SHOULD tell them apart by `provenance.sourceKind` rather than by their names.

### New record types

| Record | About (`subject`) | Required in `data` | Optional in `data` | Privacy floor |
| --- | --- | --- | --- | --- |
| **Annotation** | the record it comments on | `about`, `kind` | `finding.status`, `agrees`, `note`, `confidence`, `evidence`, `window`, `location` | that of the records it comments on |
| **Item** | the item's GTIN | `gtin`, `name`, `active` | `brand`, `size` (`value`, `unit`), `department`, `category`, `gpcBrick`, `casePack` | operational |
| **Price** | the price's own id | `window`, `gtin`, `priceType`, `amount` | `unitPrice` (`amount`, `per`), `promotion` (`id`, `name`) | operational |
| **StoreProfile** | the store | `hours` (`day`, `open`, `close`) | `exceptions` (`date`, `closed`, `open`, `close`, `note`), `teams` (`id`, `name`, `departments`, `zones`, `taskKinds`), `checkout` (`staffedLanes`, `selfCheckoutStations`), `rules` (`id`, `description`, `metric`, `comparator`, `threshold`, `unit`) | operational |
| **FeedStatus** | the feed | `window`, `state` | `recordTypes`, `coverage` (`zones`, `fixtures`, `completeness`), `outages` (`start`, `end`, `reason`) | operational |
| **SalesSummary** | the item's GTIN | `window`, `gtin`, `units`, `sales` | | aggregate |
| **Inventory** | the item's GTIN | `gtin`, `onHand.backroom` | `onHand.salesFloor`, `onOrder` (`units`, `due`) | operational |

Every new type also needs `provenance`, as every record does.

- **Annotation** is a comment on records that already exist: a vision model's second look at a shelf read, an agent's review of an incident, or a note. It MUST NOT change the state of anything. The facing, incident or task keeps the state its own records give it, and the rule that the newest record about a subject is its current state doesn't apply to an Annotation. Its `subject` is the first id in `about`. Its privacy class MUST be at least that of every record it comments on. A second look that takes a fresh picture also sends it as Evidence, named in `evidence`.
- **Item, Price, StoreProfile, FeedStatus, SalesSummary and Inventory** are the reference records from the [reference data proposal](docs/rfc/reference-records.md), now accepted. They say what a store is and how it runs, so an agent can answer from data rather than from conventions written into its code. Each is per store, like every other record. A change is a new record with the same `subject`, and the newest that has arrived describes the current state.
  - **Item** is a store-facing slice of the item master or GS1 GDSN, not a replacement for them. `department` and `category` are the retailer's own; `gpcBrick` is the GS1 Global Product Classification brick, 8 digits.
  - **Price** is what the store means to charge, which a shelf tag or a source's `systemPrice` is checked against. Its `subject` is the price's own id rather than the GTIN, because an item can have a regular and a promotion price in effect at the same time. A price applies only within its `window`, and only once it has arrived.
  - **StoreProfile** gives the store's regular `hours`, one entry per day open, with a day not listed meaning closed, and dates that differ in `exceptions`. A team's `id` is the value a Task's `assignedTo` uses for it; teams are never named people. A rule is a named threshold an agent can check and quote, such as `avgWaitSeconds` `>=` `180`.
  - **FeedStatus** is the running counterpart of a feed manifest. A consumer that finds no records from a part of the store reads it before saying nothing happened there.
  - **SalesSummary** is aggregate only, net of returns. No transactions, baskets or shoppers.
  - **Inventory** is the inventory system's count. What is really on the shelf still comes from ShelfObservations.

### New fields

- **provenance.sourceKind**, on every record: what kind of source sent it, such as a shelf-scanning robot or a shelf camera. A consumer that compares sources, such as a robot's read against a camera's, tells them apart by this, never by their names.
- **Task approval**: a Task's optional `approval` says who approved it before it was raised, and when, such as a store manager approving a task an agent proposed. `approvedBy` is the associate, by the store's id for them, such as `associate:sm-01`, never a person's name; `approvedAt` is when. Both are required within `approval`, which is optional because a task the task system raises under the store's own rules has no approver. It is not a task state: the task still starts at `open`.

### New vocabularies

All are open: a reader treats a value it doesn't know as the one named.

| Vocabulary | Values | Unknown value reads as |
| --- | --- | --- |
| `sourceKind` | `shelf_robot`, `shelf_camera`, `shelf_label`, `associate_audit`, `people_counting`, `shopper_tracking`, `loss_prevention`, `vision_model`, `task_management`, `space_planning`, `item_master`, `price_file`, `point_of_sale`, `inventory`, `store_operations`, `integration`, `other` | `other` |
| `annotationKind` | `second_look`, `review`, `note` | `note` |
| `priceType` | `regular`, `promotion`, `clearance`, `member` | `regular` |
| `feedState` | `ok`, `partial`, `down` | `partial` |
| `weekday` | `monday` to `sunday` | not applicable |

The closed `recordType` vocabulary gains `oiss.Annotation`, `oiss.Item`, `oiss.Price`, `oiss.StoreProfile`, `oiss.FeedStatus`, `oiss.SalesSummary` and `oiss.Inventory`. As for any record type it doesn't know, a 0.2 reader skips them and treats them as `restricted`.

### New rules

- An Annotation's `about` MUST start with its `subject` (validator rule `subject-matches-about`).
- An Item's, SalesSummary's and Inventory's `gtin` MUST equal its `subject` (`subject-matches-gtin`).
- A StoreProfile's `subject` MUST equal `oissstore` (`subject-matches-store`).
- A FeedStatus outage MUST NOT start after it ends (`window-order`).
- The synthetic GTIN rule now covers the new `gtin` fields too (`synthetic-gtin`).
- A Task's `approval.approvedAt` MUST NOT be later than the record's `time` (`approval-before-record`), and every later record of the task MUST carry the same `approval`.

### Schema files

- New: `annotation`, `item`, `price`, `store-profile`, `feed-status`, `sales-summary` and `inventory` `.schema.json`.
- `envelope.schema.json`: `oissversion` is `0.3`, and each new type has its `data` schema and privacy floor.
- `defs.schema.json`: `provenance.sourceKind`.
- `task.schema.json`: `approval`.
- `vocab.schema.json`: the vocabularies above.
- `feed-manifest.schema.json`: `oissversion` is `0.3`.

## 0.2

Released November 26, 2026. Schemas: [schemas/v0.2](schemas/v0.2), tag `v0.2`. Supported.

**Compatibility with 0.1:** additive, a minor change. Every 0.1 record's `data` is also valid under 0.2; only `oissversion` and `dataschema` change. A 0.1 record stays valid as a 0.1 record, and a store may hold both. Readers that ignore unknown fields can read 0.2 records, apart from extensions and vendor record types, which they skip.

**Upgrading:**

- **Producers:** set `oissversion` to `0.2` and `dataschema` to the v0.2 address. Optionally, move data OISS doesn't define into namespaced `extensions`, and publish a feed manifest.
- **Readers:** ignore fields and open-vocabulary values you don't know. Treat a privacy class or record type you don't know as `restricted`, and check each record against its own version's schemas.

### New fields

- **extensions**, on any record's `data`: data an organization adds beyond OISS, keyed by its reverse-domain namespace, such as `com.example.shelfscan`. Each entry has `data` in any JSON shape and an optional `schema` address. The `oiss.` namespace is reserved for the spec. See [spec/extensions.md](spec/extensions.md).

### New record types

- **Vendor record types:** an organization may define a record type in its own namespace, such as `com.example.FloorHazard`, with the shared fields and `provenance` required ([vendor-record.schema.json](schemas/v0.2/vendor-record.schema.json)).

### New documents

- **Feed manifests:** [feed-manifest.schema.json](schemas/v0.2/feed-manifest.schema.json). Each connected system states which record types it writes and reads, and in which versions, so a retailer can see who must move before a version is retired. Not a record. See [spec/feeds.md](spec/feeds.md).

### Vocabularies

- **Closed vocabularies:** privacy classes and record types are marked closed. A reader treats a privacy class or record type it doesn't know as `restricted`. Every other vocabulary is open: a value a reader doesn't know reads as `unknown` or "other" rather than making the record invalid.

### New rules

- **No personal data in extensions:** the rule that records carry no biometric or personal data now covers extensions and vendor record types, with a check on field names in the validator (`no-personal-data`).
- **Versioning:**
  - A record is checked against its own version's schemas.
  - Records of several versions may sit in one store, and the newest about a subject describes its current state.
  - Producers validate strictly; readers ignore what they don't know.
  - The spec sets out how a version is added, frozen at its tag, deprecated and retired.
  - A record naming a version the validator doesn't know fails as `unsupported-version`.

  See [spec/versioning.md](spec/versioning.md).
- **Schema addresses:** each version's schemas are published at an address that includes its git tag, and a released version's folder never changes; CI checks it against its tag.

### Schema files

- New: `feed-manifest.schema.json` and `vendor-record.schema.json`.
- `envelope.schema.json`: `oissversion` is `0.2`; `type` also accepts a vendor record type.
- `defs.schema.json`: `extensions`, and `extensions` in the fields every record's `data` may carry.

## 0.1

Released November 25, 2026. Schemas: [schemas/v0.1](schemas/v0.1), tag `v0.1`. Supported.

The first draft.

### Envelope

Every record is a CloudEvents 1.0 event in structured JSON mode, with `specversion`, `id`, `source`, `type`, `time`, `subject`, `dataschema` and `datacontenttype`, and three OISS attributes: `oissversion`, `oissstore` and `oissprivacy`. The record itself is in `data`, which always has `provenance`: the producing `system`, and optionally its `vendor`, `model`, the `adapter` that mapped it into OISS, and `synthetic: true` for simulated data. See [spec/envelope.md](spec/envelope.md).

### Record types

| Record | About (`subject`) | Required in `data` | Privacy floor |
| --- | --- | --- | --- |
| **StoreLayout** | the store | `store`, `zones` (also `fixtures`, `shelves`, `facings`, `cameras`, `planogramVersion`) | operational |
| **ShelfObservation** | a facing | `location`, `confidence`, `window`, and at least one of `status` and `tagPrice` (also `flags`, `observedGtin`, `planogramGtin`, `fillLevel`, `systemPrice`) | operational |
| **ZoneMetric** | a zone | `metrics`, `window`, `location` | aggregate |
| **ShopperPath** | an anonymous path | `objectClass`, `idValidUntil`, `points`, `window` | anonymous_path |
| **Incident** | an incident | `incidentType`, `status`, `confidence`, `location`, `window` (also `severity`, `gtins`, `paths`, `summary`) | restricted |
| **Evidence** | an evidence item | `mediaType`, `uri`, `redaction`, `retainUntil`, `accessRoles`, `window`, `location` (also `sha256`) | restricted |
| **Task** | a task | `kind`, `state`, `title`, `createdBy`, `location` (also `assignedTo`, `due`, `basedOn`, `verification`, `resolution`) | operational |

### Vocabularies

Record types, privacy classes (`operational`, `aggregate`, `anonymous_path`, `restricted`), shelf statuses, shelf condition flags, zone and fixture kinds, object classes, incident types and statuses, severities, task kinds, states and outcomes, and evidence redaction levels. See [spec/vocabularies.md](spec/vocabularies.md).

### Rules

- **Identifiers:** OISS ids are opaque, unique within their store and kind. Items are GS1 GTINs written as 14 digits with a valid check digit. Synthetic data uses the restricted-circulation prefixes 20 to 29 and sets `provenance.synthetic`. See [spec/identifiers.md](spec/identifiers.md).
- **Store layout:** the store, zone, fixture, shelf and facing hierarchy, with the planogram and camera placement, and every reference pointing to something in the layout. See [spec/store-layout.md](spec/store-layout.md).
- **ShelfObservation:** a source that can't see the shelf, such as a shelf label system, sends a price check with no `status`, and a missing `status` is never read as a change in availability.
- **ZoneMetric:** aggregate only, never individual shoppers.
- **ShopperPath:** anonymous, with an id that rotates by `idValidUntil`, points in time order within the window, and no appearance, face or other biometric field.
- **Incident:** a signal for a person to review, never an accusation. Only a person moves it to `confirmed` or `dismissed`.
- **Evidence:** points to media held elsewhere, with a redaction level, a retention date and the roles that may view it.
- **Task:** each status change is a new record with the same `subject`. A task that needs verification closes only at `verified`, naming the record that showed the fix.

On November 26, 2026, its schemas' `$id` moved from the `main` branch to the `v0.1` tag; nothing else in them changed.
