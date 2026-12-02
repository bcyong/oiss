import type { AnnotationData, EvidenceData, OissRecord } from "../oiss.ts";
import type { SecondLookReply } from "./secondLookShared.ts";

/**
 * A look an agent asks for while it answers: a vision model reads a picture of a shelf facing and says
 * whether it is out of stock, low or in stock, through the same server function as the second look at a
 * vendor disagreement. In the demo the page draws a fresh frame of the facing; in the Explorer the model
 * reads an image an Evidence record already points to. Either way the verdict comes back as an Annotation on
 * the shelf read it checks, which the answer cites. It never changes the facing's status.
 *
 * This file imports nothing that draws, so the tools and the assistant's loop can use it anywhere.
 */

/** Looks one question may take, across all its tool calls: each one can take up to a minute. */
export const MAX_LOOKS = 3;

export interface LookTarget {
  /** The facing id. */
  facing: string;
  /** The shelf read the look checks: the facing's latest, or the one that cites the evidence. */
  record?: string;
  /** An Evidence record whose image the model reads, instead of a fresh frame. */
  evidence?: string;
}

export type LookOutcome =
  | {
      target: LookTarget;
      ok: true;
      reply: SecondLookReply;
      /** The verdict, as an Annotation on the shelf read the look checks. */
      annotation: OissRecord<AnnotationData>;
      /** The fresh frame, when one was taken; a look at existing evidence cites that evidence instead. */
      evidence?: OissRecord<EvidenceData>;
    }
  | { target: LookTarget; ok: false; error: string };

/** Takes the looks, in the page or the answer check, and adds their records to the day. */
export type Looker = (targets: LookTarget[], t: number) => Promise<LookOutcome[]>;

/** The looks a tool call got, for the tool to report, and how many the question has taken so far. */
export interface LookRun {
  outcomes: LookOutcome[];
  /** Targets left out because the question had already taken MAX_LOOKS. */
  skipped: LookTarget[];
  /** Targets the tool couldn't look at, and why, such as a clip or an image of no facing. */
  refused: { id: string; reason: string }[];
}
