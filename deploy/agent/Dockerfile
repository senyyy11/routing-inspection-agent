FROM node:24-slim

WORKDIR /app

# 先只拷贝依赖清单，利用 Docker 层缓存：平时只改业务代码时无需重新 npm ci
COPY package.json package-lock.json ./
RUN NODE_OPTIONS=--max-old-space-size=256 npm ci --omit=dev

COPY . .

ENV NODE_ENV=production
ENV NODE_OPTIONS=--max-old-space-size=256
ENV HOST=0.0.0.0
ENV PORT=8080

EXPOSE 8080
CMD ["node", "server.js"]
