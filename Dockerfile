FROM node:22-alpine AS base

WORKDIR /app

# Install root dependencies
COPY package*.json ./
RUN npm ci --omit=dev

# Install & build frontend bundle
COPY client/package*.json ./client/
RUN npm --prefix client ci --include=dev
COPY client ./client
RUN npm --prefix client run build

# Copy backend application source
COPY server ./server

ENV NODE_ENV=production
ENV PORT=5000

EXPOSE 5000

CMD ["sh", "-c", "node server/db/migrator.js && node server/index.js"]
