# Proposal: the reference data agents need

Accepted for OISS 0.3, December 2026: all six record types are in [`schemas/v0.3`](../../schemas/v0.3) and [spec/record-types.md](../../spec/record-types.md#reference-records). The open questions below were settled as noted. Comments: [GitHub issues](https://github.com/bcyong/oiss/issues).

## The gap

OISS 0.2's seven record types say what happened in a store: where things are (StoreLayout), what was on the shelf (ShelfObservation), how busy each area was (ZoneMetric, ShopperPath), what needs a person's review and the proof (Incident, Evidence), and the work it led to (Task).

An agent answering a store's questions needs more than what happened. It needs to know what each product is, what it should cost, when the store is open, which team does what, what the store's own rules are, and whether a quiet feed means nothing happened or the feed was down. OISS 0.2 has no records for any of that, so every consumer works it out on its own:

- **Products** come from a retailer's item master in each consumer's own format, or not at all. Without one, an agent can name an item only by its GTIN, and can't route shelf work by department.
- **Prices** travel only inside ShelfObservations, as the `systemPrice` a source happened to know. There is no record of the price in effect, or of a promotion's start and end.
- **Store context**, such as opening hours, the teams tasks go to, how many checkout lanes the store has and rules like "open another lane when the wait reaches three minutes", is either inferred from other feeds (opening hours from when people-counting starts) or written into each consumer's code.
- **Coverage**: nothing says which source covered which part of the store when. An agent that sees no out-of-stock reads from an aisle can't tell a full aisle from a robot that never ran.

The OISS reference demo shows the cost. Its agents answer well for the simulated store because the store's conventions are written into its tools. Pointed at another producer's records, the same tools answered with the demo store's lane count and rules, or with nothing. An agent built to assume nothing the records don't give avoids that, but is then unable to answer many ordinary questions. The records below let any agent answer them from data, for any store.

## The record types

Each is a minor, additive change under [the versioning rules](../../spec/versioning.md): a new record type that readers of 0.2 skip. Each follows the envelope like every other record: CloudEvents attributes, `oissversion`, `oissstore`, a privacy class, `provenance`, and changes sent as new records with the same `subject`.

### First: what any agent needs to work across stores

| Record | About (`subject`) | What it says | Typical source | Privacy floor |
| --- | --- | --- | --- | --- |
| **Item** | a GTIN | What a product is: its name, brand, size, the retailer's department and category, GS1 Global Product Classification brick, case pack, and whether it is active | Item master, product information management, GS1 GDSN | operational |
| **Price** | the price's own id | The price in effect at the store over a window: regular, promotion, clearance or member, its amount and unit price, and the promotion it belongs to | Price file, promotions system, POS | operational |
| **StoreProfile** | the store | How the store runs: opening hours by day with exceptions, the teams tasks go to and what each covers (departments, zones, task kinds), checkout capacity, and the store's operating rules as named thresholds | Store operations and workforce systems | operational |

- **Item** keeps only what a store-facing consumer needs. It isn't a product information system: GS1 GDSN and a retailer's own systems stay the source, and an Item record can carry the GDSN identifiers it came from. Department and category are the retailer's own hierarchy, since that is how its teams are organized.
- **Price** is the authority a price check compares against. A ShelfObservation keeps its `tagPrice` and `systemPrice` as the source saw them; a Price record says what the store meant to charge, so an agent can tell a wrong tag from a source with stale price data.
- **StoreProfile** turns conventions into data. Teams give Task's `assignedTo` values a name and a scope, so an agent can route work without a team table of its own. Rules are named, with a description, the metric they read and a threshold, such as `open-lane: open another staffed lane when the average wait at staffed lanes reaches 180 seconds and one is closed`, so an agent can check a rule and quote it. StoreProfile is kept apart from StoreLayout because it has a different owner (store operations rather than space planning) and changes far more often.

### Next: what makes agents more useful

| Record | About (`subject`) | What it says | Typical source | Privacy floor |
| --- | --- | --- | --- | --- |
| **FeedStatus** | a feed | For an interval, which zones and fixtures a source covered, how complete its coverage was, and any outage | Each vendor's system, or the retailer's integration layer | operational |
| **SalesSummary** | a GTIN | Units sold and sales value over an interval, aggregated, with no transactions, baskets or shoppers | POS | aggregate |
| **Inventory** | a GTIN | Units on hand in the store and backroom, and on order with when they are due, as of a time | Inventory and replenishment systems | operational |

- **FeedStatus** is the running counterpart of a [feed manifest](../../spec/feeds.md), which says what a system sends at all. It is what lets an agent say "the shelf robot didn't scan aisle 4 after 2 PM" instead of "aisle 4 is fine".
- **SalesSummary** lets an agent weigh an out-of-stock by what it costs, and measure what a display or a promotion did. It is aggregate only: the transaction log stays in the POS, where standards such as OMG ARTS already describe it.
- **Inventory** lets an agent tell a shelf that needs a replenishment task from one that needs a store order, which today it can learn only after a task is cancelled for "no backroom stock".

## How agents use them

| Question | Today, from OISS 0.2 | With these records |
| --- | --- | --- |
| What's out of stock in dairy? | Facings out of stock, by GTIN, with no department | Item names and departments |
| Is that shelf tag wrong? | Only when the source sent a `systemPrice` | Compared with the Price in effect, promotions included |
| Who should fix it? | No team unless a Task already names one | The team the StoreProfile gives that department or task kind |
| Do we need another lane open? | No rule or lane count to check against | The store's own rule and capacity, quoted |
| Why are there no reads from aisle 4? | Can't tell no problems from no data | FeedStatus says whether the aisle was covered |
| Which out-of-stock matters most? | Order of discovery | Weighed by what the item sells |
| Replenish or reorder? | Learned when a task is cancelled | Inventory on hand and on order |

## What stays out

- **Transactions, baskets and loyalty data.** They carry personal data and have their own standards. SalesSummary is the aggregate an agent needs.
- **People.** StoreProfile names teams and roles, never associates. Labor schedules stay in workforce systems; a later version might add aggregate staffing counts by team and hour.
- **Full product data.** Item is a store-facing slice of what GS1 GDSN and product information systems hold, not a replacement.

## Open questions

How 0.3 settles them, for now: each store gets its own records, like every other record type (1); Item copies the fields a store-facing consumer needs and carries the GS1 classification brick, leaving GDSN as the source (2); rules are named thresholds with a metric, a comparator and a value (3); FeedStatus lists the zones and fixtures a feed covered over an interval, with an overall completeness (4); and all six came at once (5). One change from the proposal: Price's subject is the price's own id rather than the GTIN, since an item can have a regular and a promotion price in effect at the same time. Question 1 stays open in the [RFC](OISS-RFC.md#open-questions) for a later version.

1. **Scope.** Item and Price are often set for a whole chain or price zone rather than one store. Should a record name a group of stores, or should each store get its own copy?
2. **Item and GDSN.** Should Item copy the fields it needs, or point to GDSN data and carry only the retailer's own fields, such as department?
3. **Rules.** Are named thresholds enough for operating rules, or do stores need conditions an agent can evaluate, and in what language?
4. **Coverage.** How fine should FeedStatus be: per zone, per fixture, or per facing, and how often?
5. **Order.** Is Item, Price and StoreProfile the right first step, or should FeedStatus come first, since it decides whether every other answer can be trusted?
