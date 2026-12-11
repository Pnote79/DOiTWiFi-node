FROM node:22-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
    && npm cache clean --force \
    && rm -rf /root/.npm /tmp/*

COPY src ./src
COPY public ./public
COPY start.sh ./start.sh

RUN mkdir -p /app/storage && sed -i 's/\r$//' /app/start.sh && chmod +x /app/start.sh

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    TZ=Asia/Jakarta \
    ENABLE_BOT=false \
    STORAGE_DIR=/app/storage \
    NODE_OPTIONS="--max-old-space-size=96 --no-warnings"

EXPOSE 3000
VOLUME ["/app/storage"]

CMD ["node", "src/server.js"]
