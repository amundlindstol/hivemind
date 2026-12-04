# Single container: the API proxy also serves the built front end.
# docker build -t hivemind . && docker run -p 8787:8787 -e ANTHROPIC_API_KEY=... hivemind

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8787
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
# The server imports the shared planner schema from src/, run through tsx.
COPY tsconfig.json ./
COPY server ./server
COPY src ./src
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8787
CMD ["npx", "tsx", "server/index.ts"]
