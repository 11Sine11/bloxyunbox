FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY server.mjs ./
COPY worker.js ./
COPY assets ./assets
ENV PORT=3000
EXPOSE 3000
USER node
CMD ["node", "server.mjs"]
