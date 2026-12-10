# Build context is the repository root (the image also carries db/migrations and the sample files).
FROM node:20-alpine AS build
WORKDIR /app
COPY gateway/package*.json ./
RUN npm ci
COPY gateway/tsconfig*.json ./
COPY gateway/src ./src
RUN npm run build

FROM node:20-alpine AS runtime
ENV NODE_ENV=production MIGRATIONS_DIR=/app/migrations SAMPLES_DIR=/app/samples
WORKDIR /app
COPY gateway/package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY db/migrations ./migrations
COPY samples ./samples
USER node
EXPOSE 3003
HEALTHCHECK --interval=5s --timeout=3s --retries=30 CMD wget -qO- http://localhost:3003/health || exit 1
CMD ["node", "dist/main.js"]
