# syntax=docker/dockerfile:1

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS runtime

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist

RUN mkdir sounds && chown node:node sounds

# ビルドしたコードの出所を Bot のステータスに出すため。ハッシュが変わるたびに
# 以降の層が無効化されるので、依存のインストールより後ろに置く
ARG GIT_COMMIT=unknown
ENV GIT_COMMIT=$GIT_COMMIT

USER node

CMD ["node", "dist/index.js"]
