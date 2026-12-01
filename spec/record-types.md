# Record types (v0.3)

Each record type has its own schema for `data` in [`schemas/v0.3`](../schemas/v0.3), and a valid and an invalid example in [`examples`](../examples). Organizations may also define their own record types for data none of these cover; see [extensions.md](extensions.md#vendor-record-types).

| Record | About (`subject`) | What it says | Typical sources | Privacy floor |
| --- | --- | --- | --- | --- |
| StoreLayout | the store | Zones, fixtures, shelves and facings, with the planogram and camera placement | Space planning and planogram systems, ESL and item-location platforms | operational |
| ShelfObservation | a facing | On-shelf availability (in stock, low stock, out of stock), planogram compliance and price integrity | Shelf-scanning robots, fixed shelf cameras, electronic shelf labels, associate audits | operational |
| ZoneMetric | a zone | Traffic, dwell, queue length, wait time and open lanes over one interval | People counting, shopper analytics, video analytics | aggregate |
| ShopperPath | an anonymous path | One shopper's path on the floor plan | Multi-camera tracking; off by default | anonymous_path |
| Incident | an incident | A loss-prevention exception or safety incident, with a confidence | Loss-prevention and front-end vision, safety detection | restricted |
| Evidence | an evidence item | A clip or image reference, with redaction, retention date and access roles | Any vendor | restricted |
| Task | a task | A store task, such as replenish, recover or fix a shelf tag, and its status | Task management, agents | operational |
| Annotation | a record | A comment on records that already exist: a second look, a review or a note, and whether it agrees with them | Vision models, agents, people | that of the records it comments on |

## Rules worth calling out

- **ShelfObservation** needs `location` (with the facing), `confidence` and the scan `window`, and at least one of `status` and `tagPrice`. A source that sees the shelf reports `status`. A source that only knows the price, such as an electronic shelf label (ESL) system confirming the price a label shows, sends a price check with `tagPrice` and `systemPrice` and no `status`, and consumers MUST NOT read a missing `status` as a change in availability. `observedGtin` is the item seen and `planogramGtin` the item the planogram assigns, so a misplaced item shows in the data. `tagPrice` is what the shelf tag or ESL shows and `systemPrice` what the price file or POS charges, so a price mismatch shows too.
- **ZoneMetric** is aggregate only: counts and averages, never individual shoppers.
- **ShopperPath** carries an anonymous path id that rotates. `idValidUntil` says when the producer must switch to a new id, and every point must come before it. Points are in time order and inside the window. No appearance, face or other biometric field is allowed.
- **Incident** is a signal, not an accusation. Its `status` starts at `open`, and only a person moves it to `confirmed` or `dismissed`.
- **Evidence** points to media held in an evidence store. It MUST give a `redaction` level, a `retainUntil` date and the `accessRoles` that may view it, such as asset protection or the store manager.
- **Task** status changes are new records with the same `subject`. A task with `verification.required` closes at `verified`, and a `verified` task MUST name the record that showed the fix in `verification.verifiedBy`, such as the next shelf scan. A task MAY carry a `resolution` saying how it ended: an `outcome`, an optional `note`, who resolved it (`resolvedBy`) and when (`resolvedAt`). A cancelled task gives the reason, such as `no_backroom_stock`. A loss prevention review task gives the disposition, such as `confirmed_loss`, `customer_paid` or `false_alarm`. The vendor's Incident stays as the vendor sent it; a consumer reads the store's finding from the review task whose `basedOn` names the Incident.
- **Annotation** is a comment on records that already exist, never a new fact about what they describe. Its `subject` is the id of the record it comments on, which is also the first id in `about`; `about` may name more, such as the two reads a second look settles. It gives its `kind` (`second_look`, `review` or `note`), and MAY give a `finding` in the vocabulary of the records it comments on, such as the shelf `status` a vision model saw, whether it `agrees` with them, a short `note`, a `confidence` and the `evidence` it looked at. It MAY copy their `location`, so a consumer can find annotations by place.
  - An Annotation MUST NOT change the state of anything. A consumer MUST NOT read it as a new observation of a facing, a new status of an incident or a new state of a task: the facing, incident or task keeps the state its own records give it, and the newest-record rule in [versioning.md](versioning.md) doesn't apply to it. A consumer shows it beside the records it is about. Only a new record of their own type, from a source that sees the thing or a person through a Task, changes that state.
  - Its privacy class MUST be at least that of every record it comments on, so a comment never shows more than the record does.
  - A second look that takes a fresh picture also sends that picture as an Evidence record, which the Annotation names in `evidence`.
