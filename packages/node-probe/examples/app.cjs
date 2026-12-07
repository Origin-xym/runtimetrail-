'use strict';

const { summarize, OrderService } = require('./lib/order-service.cjs');

async function main(platform) {
  const service = new OrderService();
  const rows = service.list(platform);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const summary = summarize(platform);
  return { rows, summary };
}

module.exports = { main };
