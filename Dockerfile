# CrewProxy: local multi-AI team panel
#   docker compose up -d          -> http://<host>:3131
# Everything the app writes (state, history, memory, secrets, outputs, workspace) lives in /app/data -> mount it.
FROM node:20-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3131 \
    DATA_DIR=/app/data

WORKDIR /app

# Optional: install agent CLIs into the image, e.g.
#   docker compose build --build-arg AGENT_CLIS="@openai/codex @google/gemini-cli"
# They still need their own login/API keys inside the container. Leave empty to use
# Provider (API) and Ollama employees only.
ARG AGENT_CLIS=""
RUN if [ -n "$AGENT_CLIS" ]; then \
      apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates \
      && rm -rf /var/lib/apt/lists/* \
      && npm install -g --omit=dev $AGENT_CLIS && npm cache clean --force; \
    fi

# Dependencies first (better layer caching). Only runtime deps: mammoth.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY examples ./examples
COPY LICENSE README.md .env.example ./

# Run as the unprivileged "node" user (uid 1000). The data folder must be writable by it.
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

EXPOSE 3131
VOLUME ["/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3131)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
