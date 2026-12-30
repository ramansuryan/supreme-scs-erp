FROM node:22-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends tzdata python3 make g++ \
    && npm ci --omit=dev \
    && apt-get purge -y --auto-remove python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY . .
ENV NODE_ENV=production DATA_DIR=/data PORT=3000 TZ=Asia/Kolkata
VOLUME ["/data"]
EXPOSE 3000
RUN mkdir -p /data && chown node:node /data
USER node
CMD ["node", "src/server.js"]
