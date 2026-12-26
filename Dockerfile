FROM node:24-alpine

WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY src ./src
COPY scripts ./scripts
COPY public ./public
COPY README.md ./

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    EVAL_ENABLED=true \
    PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test \
    DB_PATH=/app/data/tomato.sqlite

RUN mkdir -p /app/data
EXPOSE 3000
CMD ["npm", "start"]
