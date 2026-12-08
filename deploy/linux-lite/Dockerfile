FROM node:22-bookworm-slim
WORKDIR /opt/ra
COPY deploy/linux-lite/package.json deploy/linux-lite/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --cache /tmp/ra-npm-cache \
    && rm -rf /tmp/ra-npm-cache
COPY lib/ lib/
# The file protocol shares one rules module with the browser.
COPY app/js/shared-rules.js app/js/
COPY cli/pair-mcp.mjs cli/
COPY server/config.mjs server/control-log.mjs server/linux-lite.mjs server/task-timing.mjs server/
COPY server/agent/new-task-approval.mjs server/agent/operation-errors.mjs server/agent/setting-feedback.mjs server/agent/task-workspace.mjs server/agent/
COPY server/agents/definitions.mjs server/agents/
COPY server/fusion/contract.mjs server/fusion/
COPY server/phone/agent.mjs server/phone/safety.mjs server/phone/
COPY server/kernel/ledger-owners.mjs server/kernel/relay-ledger.mjs server/kernel/
COPY server/http/approval.mjs server/http/entries.mjs server/http/paired-hub.mjs server/http/ratelimit.mjs server/http/relay.mjs server/http/static.mjs server/http/transfer.mjs server/http/
COPY server/http/transfer/ server/http/transfer/
COPY server/hub/adapter.mjs server/hub/mobile-protocol.mjs server/hub/mobile-relay.mjs server/hub/protocol.mjs server/hub/storage.mjs server/hub/
COPY server/peer/access.mjs server/peer/agent.mjs server/peer/
COPY server/terminal/short-command.mjs server/terminal/
COPY server/integrations/chatgpt/auth.mjs server/integrations/chatgpt/local-files.mjs server/integrations/chatgpt/
COPY server/integrations/ra-mcp/authorization.mjs server/integrations/ra-mcp/cluster-overview.mjs server/integrations/ra-mcp/compact.mjs server/integrations/ra-mcp/errors.mjs server/integrations/ra-mcp/file-reads.mjs server/integrations/ra-mcp/host-hardware.mjs server/integrations/ra-mcp/host-tools.mjs server/integrations/ra-mcp/http-server.mjs server/integrations/ra-mcp/hub-adapter.mjs server/integrations/ra-mcp/ledger-file.mjs server/integrations/ra-mcp/linux-lite.mjs server/integrations/ra-mcp/operation-archive.mjs server/integrations/ra-mcp/operation-receipt.mjs server/integrations/ra-mcp/protocol.mjs server/integrations/ra-mcp/receipt-tickets.mjs server/integrations/ra-mcp/result-view.mjs server/integrations/ra-mcp/schemas.mjs server/integrations/ra-mcp/task-state.mjs server/integrations/ra-mcp/workspace.mjs server/integrations/ra-mcp/
COPY server/integrations/ra-mcp/platform/ server/integrations/ra-mcp/platform/
RUN chmod -R a+rX app cli lib server package.json package-lock.json \
    && install -d -m 0700 -o node -g node /home/node/.agent-remote
USER node
ENV HOST=0.0.0.0
EXPOSE 3939
CMD ["node", "server/linux-lite.mjs"]
