FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

# Copy only application source (zero external npm runtime dependencies)
COPY package.json ./
COPY src ./src

# Pre-create writable /data directory owned by node (UID 1000) so named Docker volumes work out-of-the-box
RUN mkdir -p /data && chown -R node:node /data

# Run as non-root user for container security best practices
USER node

EXPOSE 7000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:7000/health >/dev/null 2>&1 || exit 1

CMD ["node", "src/server.js"]
