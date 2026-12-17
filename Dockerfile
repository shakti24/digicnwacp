# Minimal image for the Chrome/Puppeteer diagnostic server.
# Uses Debian's own "chromium" package (apt pulls in every shared library it
# needs automatically) instead of Puppeteer's bundled download, so the build
# doesn't depend on reaching Google's Chrome-for-Testing CDN.
FROM node:20-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ca-certificates \
    fonts-liberation \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json* ./
# --ignore-scripts: skip the "postinstall: npx puppeteer browsers install chrome"
# step entirely - we're using apt's chromium instead (see CHROME_PATH below).
RUN npm ci --ignore-scripts || npm install --ignore-scripts

COPY server.js puppeteerrc.cjs ./

ENV CHROME_PATH=/usr/bin/chromium
ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
