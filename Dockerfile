FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY slack-host-network.mjs slack-user.mjs slack-files.mjs slack-session.mjs slack-rich-text.mjs slack-reads.json ./
USER node
CMD ["node", "slack-user.mjs", "--https"]
