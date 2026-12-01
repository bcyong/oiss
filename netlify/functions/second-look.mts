import { handleSecondLook } from "../../web/src/assistant/secondLookProxy.ts";

// The second look's model proxy, for the vendor disagreements: NVIDIA Nemotron 3 Nano Omni reads a shelf-camera
// frame of the facing and says whether it is out of stock, low or in stock. Same key as the assistant
// (NVIDIA_API_KEY). NVIDIA_VISION_MODEL names another vision model; "off" turns the second look off. A Cosmos
// model can run on its own OpenAI-compatible server instead of NVIDIA's: COSMOS_URL is its base URL and
// COSMOS_API_KEY its key, if it wants one.
// See docs/deploy-netlify.md.
export default (request: Request) =>
  handleSecondLook(request, { key: process.env.NVIDIA_API_KEY, model: process.env.NVIDIA_VISION_MODEL, cosmosUrl: process.env.COSMOS_URL, cosmosKey: process.env.COSMOS_API_KEY });

export const config = { path: "/api/second-look" };
