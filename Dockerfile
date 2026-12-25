FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY scripts ./scripts
# Optional: copy a web app build into ./public and set STATIC_DIR=/app/public to serve it from here.
EXPOSE 4000
USER node
CMD ["node", "src/index.js"]
