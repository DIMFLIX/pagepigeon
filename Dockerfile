FROM node:24-alpine AS build
WORKDIR /app
RUN apk add --no-cache python3 make g++ git
COPY package.json package-lock.json ./
COPY patches ./patches
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY assets ./assets
RUN mkdir -p /data /tmp/book-search-downloads /tmp/book-search-habr /tmp/book-search-web /conversion-jobs \
    && chown -R node:node /data /tmp/book-search-downloads /tmp/book-search-habr /tmp/book-search-web /conversion-jobs
USER node
CMD ["node", "dist/main.js"]
