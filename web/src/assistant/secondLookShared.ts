/**
 * The second look's request and reply, shared by the page and the server function. This file imports
 * nothing, so the server function's bundle stays free of the page's day index.
 */

/** The vision model that takes the second look: NVIDIA Nemotron 3 Nano Omni, hosted by NVIDIA. */
export const SECOND_LOOK_MODEL = "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning";
/**
 * NVIDIA Cosmos Reason 2. NVIDIA has switched its hosted API off, and the newer Cosmos3 Nano Reasoner isn't
 * served to the demo's key yet, so Cosmos runs only when NVIDIA_VISION_MODEL names it.
 */
export const COSMOS_MODEL = "nvidia/cosmos-reason2-8b";
/** Tried once when another model named by NVIDIA_VISION_MODEL is gone or gives no verdict. */
export const SECOND_LOOK_FALLBACK_MODEL = SECOND_LOOK_MODEL;

/** A vision model's name as NVIDIA's catalog shows it, for the page. */
export function visionModelName(id: string | undefined): string {
  if (id === COSMOS_MODEL) return "NVIDIA Cosmos Reason 2";
  if (id === "nvidia/cosmos3-nano-reasoner") return "NVIDIA Cosmos 3 Nano Reasoner";
  if (id === SECOND_LOOK_MODEL) return "NVIDIA Nemotron 3 Nano Omni";
  return id ?? "a vision model";
}

export const SECOND_LOOK_STATUSES = ["out_of_stock", "low_stock", "in_stock"] as const;
export type SecondLookStatus = (typeof SECOND_LOOK_STATUSES)[number];

export interface SecondLookInput {
  /** The shelf-camera frame, as a data URL of a JPEG or PNG. */
  image: string;
  /** A close-up of the outlined facing, cut from the frame and enlarged: what a Cosmos model is shown. */
  closeUp?: string;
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
  /** A frame is about 30 KB, and so is its close-up; this leaves room for larger ones. */
  maxImageBytes: 400_000,
  maxItemChars: 80,
  maxReasonChars: 160,
} as const;
