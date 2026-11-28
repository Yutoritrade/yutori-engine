# The yutori engine. The site (web/) deploys separately.
#
#   docker build -t yutori-engine .
#   docker run -d --name yutori-engine -p 4100:4100 \
#     --env-file .env.mainnet -v yutori-data:/app/data yutori-engine
#
# State (positions, sealed agent keys, anchor batches) lives in /app/data:
# keep it on a volume and back it up. Secrets come only from the env file.

FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY tsconfig.json ./
COPY src ./src

RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://localhost:'+(process.env.ENGINE_PORT||4100)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node_modules/.bin/tsx", "src/engine/main.ts"]
