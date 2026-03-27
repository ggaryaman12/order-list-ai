# yelo-order-ai-service

Standalone order-list AI service extracted from the local copilot platform.

Purpose:
- keep order-list AI isolated from the broader copilot project
- make later migration into `yelo-server` simpler
- provide the same `/api/order-list-ai` contract already used by the dashboard

## What lives here
- order-list planner
- order-list context
- order-list memory
- exact customer email/phone resolution via `tb_vendors`
- exact total-count pagination
- Ollama/Gemini runtime helpers
- read-only MySQL execution helpers

## Run
```bash
cd /Users/aryamangupta/YELO/yelo-order-ai-service
cp .env.example .env.local
npm install
node --env-file=.env.local src/server.js
```

Default port: `3010`

## Dashboard wiring
Point dashboard `copilotBaseUrl` to:
- `http://localhost:3010`

The API contract remains:
- `POST /api/order-list-ai`
