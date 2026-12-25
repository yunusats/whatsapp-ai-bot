# Sunucu kurulumu: bot + panel. Veriler /data biriminde kalir.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-fund --no-audit
COPY src ./src
COPY public ./public
ENV NODE_ENV=production BOT_DATA_DIR=/data PANEL_HOST=0.0.0.0
VOLUME /data
EXPOSE 3400
CMD ["node", "src/index.js"]
