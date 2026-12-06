# Invalid examples

Each file breaks one rule. The validator must reject every one of them.

| File | What's wrong |
| --- | --- |
| `store-layout-dangling-shelf.json` | shelf points at a fixture that isn't in the map (map-references) |
| `shelf-observation-bad-check-digit.json` | GTIN check digit is wrong (schema format gtin) |
| `shelf-observation-no-status-or-price.json` | reports neither on-shelf availability nor a tag price (schema anyOf) |
| `zone-metric-window-reversed.json` | window starts after it ends (window-order) |
| `shopper-path-face-field.json` | carries a biometric field, which OISS doesn't allow (schema unevaluatedProperties) |
| `incident-wrong-privacy.json` | an Incident must be privacy class restricted (schema) |
| `evidence-no-retention.json` | evidence has no retention date (schema required) |
| `task-verified-without-proof.json` | a verified task must name the record that showed the fix (schema) |
| `task-unknown-outcome.json` | a task's outcome isn't one the vocabulary lists (schema enum) |
| `task-approved-after-record.json` | a task says it was approved after the record that raised it (approval-before-record) |
| `extension-face-field.json` | an extension carries a face embedding, which OISS doesn't allow anywhere (no-personal-data) |
| `extension-reserved-namespace.json` | an extension uses the oiss. namespace, which is reserved for the spec (schema) |
| `shelf-observation-unknown-version.json` | names OISS 0.4, which doesn't exist yet (unsupported-version) |
| `annotation-unknown-finding.json` | an Annotation's finding gives a shelf status the vocabulary doesn't list (schema) |
| `item-subject-not-gtin.json` | an Item's subject isn't its GTIN (subject-matches-gtin) |
| `price-no-window.json` | a Price doesn't say when it is in effect (schema required) |
| `store-profile-bad-hours.json` | opening hours written as 7am instead of 07:00 (schema) |
| `feed-status-completeness-over-one.json` | a feed claims to have covered more than all of what it should (schema) |
| `sales-summary-wrong-privacy.json` | a SalesSummary must be privacy class aggregate or restricted (schema) |
| `inventory-negative-on-hand.json` | a negative count of units in the backroom (schema) |
| `vendor-record-type-phone-number.json` | a vendor record type carries a phone number (no-personal-data) |
