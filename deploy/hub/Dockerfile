FROM node:22-bookworm-slim
WORKDIR /opt/ra
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY --chown=node:node server ./server
COPY --chown=node:node lib ./lib
RUN install -d -m 0700 -o node -g node /var/lib/ra-hub
USER node
ENV RA_HUB_DATA_DIR=/var/lib/ra-hub
EXPOSE 8787
ENTRYPOINT ["node", "server/hub/main.mjs"]
CMD ["serve"]
