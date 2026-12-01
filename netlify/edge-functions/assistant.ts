import { handleAssistant } from "../../web/src/assistant/proxy.ts";

// The Store Operations Assistant's model proxy, as a Netlify Edge Function so the agent's answer can stream:
// an edge function has to start its response within 40 seconds but may then keep streaming, where a
// synchronous function is cut off after 60. The NVIDIA API key lives only in the site's environment variables
// (NVIDIA_API_KEY). NVIDIA_MODEL, NVIDIA_ROUTER_MODEL and NVIDIA_SAFETY_MODEL can name other NVIDIA-hosted
// models for the answer, the routing and the content safety check; NVIDIA_SAFETY_MODEL=off turns the check
// off. See docs/deploy-netlify.md.

declare const Netlify: { env: { get(name: string): string | undefined } };

export default (request: Request, context: { ip?: string }) =>
  handleAssistant(request, {
    key: Netlify.env.get("NVIDIA_API_KEY"),
    model: Netlify.env.get("NVIDIA_MODEL"),
    routerModel: Netlify.env.get("NVIDIA_ROUTER_MODEL"),
    safetyModel: Netlify.env.get("NVIDIA_SAFETY_MODEL"),
    ip: context.ip,
  });

export const config = { path: "/api/assistant" };
