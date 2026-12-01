import { handleSecondLook } from "../../web/src/assistant/secondLookProxy.ts";

// The second look's model proxy, for the vendor disagreements: NVIDIA Nemotron 3 Nano Omni reads a shelf-camera
// frame of the facing and says whether it is out of stock, low or in stock. Same key as the assistant
// (NVIDIA_API_KEY). NVIDIA_VISION_MODEL names another vision model; "off" turns the second look off. A Cosmos
// model can run on its own OpenAI-compatible server instead of NVIDIA's: COSMOS_URL is its base URL and
// COSMOS_API_KEY its key, if it wants one. Behind Cloudflare Tunnel and Access, COSMOS_ACCESS_CLIENT_ID and
// COSMOS_ACCESS_CLIENT_SECRET are the Access service token that lets the function through.
// See docs/deploy-netlify.md.
const env = process.env;
const cosmosAccess = env.COSMOS_ACCESS_CLIENT_ID && env.COSMOS_ACCESS_CLIENT_SECRET ? { id: env.COSMOS_ACCESS_CLIENT_ID, secret: env.COSMOS_ACCESS_CLIENT_SECRET } : undefined;

export default (request: Request) =>
  handleSecondLook(request, { key: env.NVIDIA_API_KEY, model: env.NVIDIA_VISION_MODEL, cosmosUrl: env.COSMOS_URL, cosmosKey: env.COSMOS_API_KEY, cosmosAccess });

export const config = { path: "/api/second-look" };
