/**
 * The second look's request and reply, shared by the page and the server function. This file imports
 * nothing, so the server function's bundle stays free of the page's day index.
 */

export const SECOND_LOOK_STATUSES = ["out_of_stock", "low_stock", "in_stock"] as const;
export type SecondLookStatus = (typeof SECOND_LOOK_STATUSES)[number];

export interface SecondLookInput {
  /** The shelf-camera frame, as a data URL of a JPEG or PNG. */
  image: string;
  /** The item the planogram puts on the facing, as the store names it. */
  item: string;
  /** Its category, such as Milk or Soda. */
  category: string;
}

export interface SecondLookReply {
  /** The NVIDIA model that answered, as NVIDIA's catalog names it. */
  model: string;
  status: SecondLookStatus;
  /** From 0 to 1, as the model rated its own answer. */
  confidence: number;
  /** One short sentence on what the model saw. */
  reason: string;
}

export const SECOND_LOOK_LIMITS = {
  /** A frame is about 30 KB; this leaves room for a larger one. */
  maxImageBytes: 400_000,
  maxItemChars: 80,
  maxReasonChars: 160,
} as const;
