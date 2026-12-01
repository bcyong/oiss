# Deploy the demo on Netlify

The site is static, the OISS landing page at `/`, the RFC at `/rfc/`, the demo store at `/demo/`, the records Explorer at `/explorer/`, the spec browser at `/spec/` and the repository overview at `/github/`, plus a Netlify Edge Function for the demo's Store Operations Assistant and Netlify Functions for its stock forecast and second look. Netlify builds it from this repository on every push, using the settings in [`netlify.toml`](../netlify.toml), so the only things to set in the Netlify dashboard are the linked repo and the assistant's API key.

## Link the repository (once)

1. In Netlify, choose **Add new project** (**Add new site** in older dashboards) → **Import an existing project** → **GitHub**, and pick `bcyong/oiss`.
2. Leave the build settings empty. Netlify reads them from `netlify.toml`:
   - Build command: `npm run build:web`
   - Publish directory: `web/dist`
   - Node version: 22
3. Set the production branch to `main` and deploy.

After that:

- Every push to `main` deploys the live site.
- Every pull request gets its own deploy preview, linked from the pull request.

## Switch on the Store Operations Assistant

The demo's **Ask the store** tab calls an NVIDIA-hosted model through the edge function in [`netlify/edge-functions/assistant.ts`](../netlify/edge-functions/assistant.ts), served at `/api/assistant`. The key stays on the server: the page never sees it.

1. Get an API key from [build.nvidia.com](https://build.nvidia.com).
2. In Netlify, open the project's **Project configuration** → **Environment variables** and add `NVIDIA_API_KEY` with the key, scoped to Functions.
3. Optionally pick other NVIDIA-hosted models. Each falls back once if NVIDIA has retired it (it answers 404 or 410).
   - `NVIDIA_MODEL` writes the answers and calls the tools. The default is `nvidia/nemotron-3-ultra-550b-a55b`, with `nvidia/nemotron-3.5-lightning-30b-a3b` as the fallback.
   - `NVIDIA_ROUTER_MODEL` picks the agent for each question. The default is `nvidia/nemotron-3.5-lightning-30b-a3b`, with the answer model as the fallback.
   - `NVIDIA_SAFETY_MODEL` screens each question and each answer. The default is `nvidia/nemotron-3.5-content-safety`, with `nvidia/llama-3.1-nemotron-safety-guard-8b-v3` as the fallback. `off` turns the check off. If the safety model can't be reached, the assistant carries on and marks the answer as not checked.
4. Redeploy. Until the key is set, the tab says the assistant isn't switched on yet.

The availability agent's stock forecast uses the same key, through a second function in [`netlify/functions/forecast.mts`](../netlify/functions/forecast.mts), served at `/api/forecast`. It calls NVIDIA Kumo Relational, a foundation model for predictions over relational data, hosted by NVIDIA. The page sends rows of facing features built from the records up to the playback time: each of the robot's earlier passes, labeled by whether its next pass found the facing out of stock, and each facing that isn't out of stock now. The function checks every value, builds the Kumo request itself with its schema and task fixed, and sends back only a chance for each facing. Set `NVIDIA_FORECAST` to `off` to turn the forecast off; the agent then answers from shelf reads alone. The forecast has its own per-visitor limit of the same size, caps each request at 1.5 MB and gets at most 55 seconds.

The second look at a vendor disagreement uses the same key, through a third function in [`netlify/functions/second-look.mts`](../netlify/functions/second-look.mts), served at `/api/second-look`. When the shelf-scanning robot and a shelf camera disagree about whether a facing has stock, the page draws the frame that shelf camera would take, from what the simulated store really has on the shelf, and sends it as a JPEG with the item's name and category, along with a close-up of the outlined facing cut from the frame and enlarged three times. The function writes the prompt itself and asks NVIDIA Nemotron 3 Nano Omni (`nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`), hosted by NVIDIA, to answer without long reasoning whether the outlined facing is out of stock, low or in stock, and sends back only that status, a confidence and one short reason. The demo was built for NVIDIA Cosmos Reason, NVIDIA's vision model for the physical world, but in November 2026 NVIDIA has switched off the hosted API for Cosmos Reason 2, and its newer Cosmos3 Nano Reasoner, though listed as a free endpoint, isn't served to the demo's key. To try Cosmos, set `NVIDIA_VISION_MODEL` to its model id. A Cosmos model is asked differently from Nemotron: it is shown only the close-up, says what stands inside the outline and picks how full the space is from a fixed list (empty, one or two units, under a quarter, about a quarter, about half, about three quarters, full), held to that by a JSON schema, and the function applies the store's rule to its answer: nothing standing is out of stock, up to about a quarter is low, more is in stock. Cosmos sees the shelf well but applies "under a quarter" poorly, and on 378 fresh test frames Cosmos 3 Nano answered 95% right this way against 87% with Nemotron's question (see oiss-metropolis-lab's `local-cosmos`). Cosmos doesn't have to be NVIDIA's: set `COSMOS_URL` to the base URL of any OpenAI-compatible server that runs it, such as llama.cpp's `llama-server` (`https://…/v1`), and `COSMOS_API_KEY` if that server wants a key; the function then needs no NVIDIA key for the second look. The server has to be reachable from Netlify, so a model on a private machine needs a way in from the internet. The demo's runs on a home machine behind a Cloudflare Tunnel, which opens no port there, with a Cloudflare Access application on its hostname that lets through only requests carrying an Access service token: set `COSMOS_ACCESS_CLIENT_ID` and `COSMOS_ACCESS_CLIENT_SECRET` to that token, and the function sends it as the `CF-Access-Client-Id` and `CF-Access-Client-Secret` headers to that server only, never to NVIDIA. A request Access turns away is redirected to its login page; the function takes that as a refusal, doesn't follow it, and falls back. If that server can't give an answer, whether it can't be reached, doesn't answer within 35 seconds, is busy, turns its key down, errs or answers without a fullness, the function asks Nemotron 3 Nano Omni once when it has an NVIDIA key, with the whole frame and Nemotron's own question, and the reply names the model that answered. A Cosmos model at NVIDIA instead falls back only when it is gone or gives no verdict, since Nemotron sits behind the same endpoint and key. Set `NVIDIA_VISION_MODEL` to `off` to turn the second look off. It has its own per-visitor limit of the same size, caps each frame and close-up at 400 KB and gets at most 35 seconds, then 20 for the fallback. To score Cosmos on frames beyond the golden day, `npm run export:cases -w web -- <dir> <date> <seed>...` writes every availability disagreement on the days it simulates, frames, close-ups and expected answers, and `npm run export:ambiguous -w web -- <dir> <date> <per-kind> <seed>...` writes frames built to sit on the hard edges, such as a facing about half full or one unit of the wrong item. The Assistant answer check workflow's second-look job draws each availability disagreement on the golden day, asks the model through this same function, checks the verdict against the simulated shelf, says whether the cross-check against the facing's other records would have flagged each wrong answer, and lists the vision models NVIDIA hosts.

The function builds every model request itself from the agent definitions in `web/src/assistant/agents.ts`, so the key can only answer the assistant's questions. It refuses other sites' pages, caps each request's size and limits each visitor to 60 model calls per 10 minutes. That limit is kept in memory by each function instance, so it is best effort; a durable per-visitor limit and a daily spending cap come with the server work in M5. The assistant is an edge function rather than an ordinary Netlify Function because Netlify cuts an ordinary function off after 60 seconds, and Nemotron 3 Ultra writing a full answer over an agent's tool results can take most of that. An edge function has to start its response within 40 seconds but may then keep streaming. So the routing step answers in one piece within 30 seconds, and each agent step streams: its response starts at once, the model's words follow as it writes them, and the page shows the answer as it is written. The answering model gets 60 seconds to start, 30 seconds between words and 3 minutes in all; if it is gone, fails or runs past that, Nemotron 3.5 Lightning answers the same step, and the answer under it names Lightning as the model that wrote it. Each safety model call gets 10 seconds; a safety model that fails or times out is skipped for a few minutes, so every question doesn't wait for it again, and the answer says the check didn't run. All of these limits are the site's own. The safety check runs once the answer is written, so a visitor sees the answer as it streams and an answer the check turns down is then replaced.

## What the build does

`npm run build:web` runs two steps:

1. `npm run golden` runs the store simulator for the golden day (store `demo-001`, Tuesday November 17, 2026, seed 20261117) and writes the OISS records to `web/public/data/`.
2. `npm run build -w web` type-checks the web app and bundles it with Vite into `web/dist/`, records included.

The records are generated at build time and never committed. CI checks that they match `sim/golden/manifest.json`, so the deployed day is the same day the tests checked.

## Run it locally first

```sh
npm install
npm run dev            # generates the golden day, then serves the site at http://localhost:5173 (demo at /demo/)
npm run build:web      # the same build Netlify runs
npm run preview -w web # serves web/dist
```

The local dev server has no functions, so **Ask the store** says the assistant runs on the deployed site. To try it locally, run the site with the Netlify CLI (`netlify dev`) with `NVIDIA_API_KEY` set in your shell.

## Check the assistant's answers

The **Assistant answer check** workflow (`.github/workflows/assistant-eval.yml`) asks the seven sample questions at 9 AM, 1 PM and 6 PM on the golden day, about 35 model calls plus a safety check on each question and answer, and checks every answer against the records its tools returned. An answer fails when it cites a record the tools didn't return, states a number, time or price that isn't in the tool results, gives a cause the records don't, names a team no tool returned, or says it raised a task it can only propose. A sample question the safety check turns down fails too. So does a question whose model call runs past the server's time limit, since a visitor would see an error; the log and the summary time every model step, so a model that is getting slower shows before it times out. The summary shows each safety verdict and the model that gave it, so a safety model that never answers shows up as "unchecked". The results land in the run's summary. Each time of day runs as its own job, `answers (9 AM)`, `answers (1 PM)` and `answers (6 PM)`, one after another, so each makes about a third of the calls; when one fails because NVIDIA answered 429 (too many requests), **Re-run failed jobs** asks just its questions again.

It runs on pull requests that change the assistant, from the Actions tab, and every Monday. It needs the same key as the site, as a repository secret: **Settings → Secrets and variables → Actions → New repository secret**, named `NVIDIA_API_KEY`. Without it the workflow says so and passes. Repository variables `NVIDIA_MODEL`, `NVIDIA_ROUTER_MODEL` and `NVIDIA_SAFETY_MODEL` pick other models, as on Netlify.

To run it yourself: `NVIDIA_API_KEY=... npm run eval:assistant -w web`, or point it at a deployed site's assistant with `EVAL_URL=https://<site>/api/assistant`. `EVAL_AT=18` asks at 6 PM only, and `EVAL_AT=9,13` at two of the times. From the Actions tab, **Run workflow** takes the same address in its `url` box, to check a deploy preview through Netlify itself.
