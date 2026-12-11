# NINSLIP TELEGRAM BOT — production image
# Runs polling mode (no TLS needed) + Express ops panel on $PORT.
FROM node:20-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY . .

# Build stage for pdfmake font vfs (already bundled with pdfmake npm package).
FROM node:20-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app /app
EXPOSE 8080
CMD ["node", "src/index.js"]