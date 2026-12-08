FROM node:22-bookworm AS dependencies
WORKDIR /opt/ra
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts --no-audit --no-fund \
    && npm rebuild node-pty --no-audit --no-fund

FROM node:22-bookworm-slim
WORKDIR /opt/ra
COPY --from=dependencies /opt/ra/node_modules node_modules/
COPY app/ app/
COPY cli/ cli/
COPY crates/ra-core/ crates/ra-core/
COPY lib/ lib/
COPY schemas/ schemas/
COPY server/ server/
COPY package.json package-lock.json ./
COPY --chmod=0644 ra-release.json ./
COPY --chmod=0755 bin/ra-core bin/ra-core
RUN install -d -m 0700 -o node -g node /home/node/.agent-remote
USER node
ENV HOST=0.0.0.0
EXPOSE 3939
CMD ["node", "server/linux-lite.mjs"]
