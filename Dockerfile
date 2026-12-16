FROM node:22-alpine
WORKDIR /app
COPY mcp-stdio.mjs /app/mcp-stdio.mjs
ENV JYNX_API_URL=https://api.getjynx.app/mcp
ENTRYPOINT ["node", "/app/mcp-stdio.mjs"]
