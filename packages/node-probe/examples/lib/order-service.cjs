'use strict';

function summarize(platform) {
  const items = listPrices(platform);
  return { platform, count: items.length, total: items.reduce((a, b) => a + b, 0) };
}

function listPrices(platform) {
  return [12, 30, 18].map((v) => (platform === 'BUFF' ? v : v + 1));
}

class OrderService {
  constructor() {
    this.cache = new Map();
  }

  list(platform, limit = 10) {
    const rows = this.load(platform);
    return rows.slice(0, limit);
  }

  load(platform) {
    if (this.cache.has(platform)) return this.cache.get(platform);
    const rows = listPrices(platform).map((price, i) => ({ id: i + 1, price }));
    this.cache.set(platform, rows);
    return rows;
  }
}

module.exports = { summarize, listPrices, OrderService };
