import { handleSecondLook } from "../../web/src/assistant/secondLookProxy.ts";

// The second look's model proxy, for the vendor disagreements: NVIDIA Nemotron 3 Nano Omni reads a shelf-camera
// frame of the facing and says whether it is out of stock, low or in stock. Same key as the assistant
// (NVIDIA_API_KEY). NVIDIA_VISION_MODEL names another vision model; "off" turns the second look off.
// See docs/deploy-netlify.md.
export default (request: Request) => handleSecondLook(request, { key: process.env.NVIDIA_API_KEY, model: process.env.NVIDIA_VISION_MODEL });

export const config = { path: "/api/second-look" };
