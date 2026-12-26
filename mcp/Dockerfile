FROM node:26.15.1-bookworm-slim
WORKDIR /app
COPY package.json ./
COPY src ./src
USER node
CMD ["node", "src/http.js"]
