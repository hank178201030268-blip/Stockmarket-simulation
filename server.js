const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = process.env.PORT || 3000;
const STARTING_CASH = 1000000;

const state = {
  cash: STARTING_CASH,
  reservedCash: 0,
  positions: {},
  reservedPositions: {},
  trades: [],
  orders: [],
};

const MARKET_SYMBOLS = {
  tw: ["2330.TW", "2317.TW", "2454.TW", "2303.TW", "2882.TW"],
  us: ["AAPL", "MSFT", "NVDA", "TSLA", "AMZN"],
  crypto: ["bitcoin", "ethereum", "solana", "dogecoin", "ripple"],
};

const MARKET_RULES = {
  tw: { feeRate: 0.001425, sellTaxRate: 0.003, marketSlippage: 0.0008 },
  us: { feeRate: 0.001, sellTaxRate: 0, marketSlippage: 0.0006 },
  crypto: { feeRate: 0.001, sellTaxRate: 0, marketSlippage: 0.0012 },
};

const quoteCache = new Map();
const QUOTE_TTL_MS = 8000;

function seedPrice(symbol, market) {
  const baseMap = { tw: 600, us: 200, crypto: 100 };
  const hash = symbol.split("").reduce((acc, c) => acc + c.charCodeAt(0), 0);
  return +(baseMap[market] + (hash % 200) + Math.random() * 10).toFixed(2);
}

async function fetchTwPrice(symbol) {
  const stooqSymbol = symbol.replace(".TW", ".TW").toLowerCase();
  const url = `https://stooq.com/q/l/?s=${stooqSymbol}&f=sd2t2ohlcv&h&e=csv`;
  const response = await fetch(url);
  if (!response.ok) throw new Error("TW source unavailable");
  const text = (await response.text()).trim();
  const lines = text.split("\n");
  if (lines.length < 2) throw new Error("TW no data");
  const cols = lines[1].split(",");
  const close = Number(cols[6]);
  if (!Number.isFinite(close) || close <= 0) throw new Error("TW invalid price");
  return +close.toFixed(2);
}

async function fetchUsPrice(symbol) {
  const stooqSymbol = `${symbol.toLowerCase()}.us`;
  const url = `https://stooq.com/q/l/?s=${stooqSymbol}&f=sd2t2ohlcv&h&e=csv`;
  const response = await fetch(url);
  if (!response.ok) throw new Error("US source unavailable");
  const text = (await response.text()).trim();
  const lines = text.split("\n");
  if (lines.length < 2) throw new Error("US no data");
  const cols = lines[1].split(",");
  const close = Number(cols[6]);
  if (!Number.isFinite(close) || close <= 0) throw new Error("US invalid price");
  return +close.toFixed(2);
}

async function fetchCryptoPrice(symbol) {
  const url = `https://api.coingecko.com/api/v3/simple/price?ids=${symbol}&vs_currencies=usd`;
  const response = await fetch(url);
  if (!response.ok) throw new Error("Crypto source unavailable");
  const payload = await response.json();
  const price = payload?.[symbol]?.usd;
  if (!Number.isFinite(price) || price <= 0) throw new Error("Crypto invalid price");
  return +Number(price).toFixed(6);
}

async function getMarketQuote(market, symbol) {
  try {
    if (market === "tw") return await fetchTwPrice(symbol);
    if (market === "us") return await fetchUsPrice(symbol);
    if (market === "crypto") return await fetchCryptoPrice(symbol);
    throw new Error("Unknown market");
  } catch (error) {
    return seedPrice(symbol, market);
  }
}

async function getQuoteCached(market, symbol) {
  const key = `${market}:${symbol}`;
  const cached = quoteCache.get(key);
  if (cached && Date.now() - cached.ts <= QUOTE_TTL_MS) return cached.price;
  const price = await getMarketQuote(market, symbol);
  quoteCache.set(key, { ts: Date.now(), price });
  return price;
}

function holdingKey(market, symbol) {
  return `${market}:${symbol}`;
}

function getPosition(market, symbol) {
  const key = holdingKey(market, symbol);
  return (
    state.positions[key] || {
      market,
      symbol,
      quantity: 0,
      avgCost: 0,
    }
  );
}

function getReservedQty(key) {
  return +(state.reservedPositions[key] || 0);
}

function availableCash() {
  return +(state.cash - state.reservedCash).toFixed(2);
}

function availableQty(market, symbol) {
  const key = holdingKey(market, symbol);
  const p = getPosition(market, symbol);
  return +(p.quantity - getReservedQty(key)).toFixed(8);
}

function calcCharges({ market, side, qty, price }) {
  const rules = MARKET_RULES[market];
  const gross = +(qty * price).toFixed(2);
  const fee = +(gross * rules.feeRate).toFixed(2);
  const tax = side === "sell" ? +(gross * rules.sellTaxRate).toFixed(2) : 0;
  const totalDebit = +(gross + fee + tax).toFixed(2);
  const netCredit = +(gross - fee - tax).toFixed(2);
  return { gross, fee, tax, totalDebit, netCredit };
}

function applyFill({ market, symbol, side, qty, price, orderId, orderType }) {
  const key = holdingKey(market, symbol);
  const position = getPosition(market, symbol);
  const charges = calcCharges({ market, side, qty, price });

  if (side === "buy") {
    if (state.cash < charges.totalDebit) {
      throw new Error("Not enough cash to settle buy order.");
    }
    const newQty = position.quantity + qty;
    const newCost =
      (position.avgCost * position.quantity + charges.totalDebit) / (newQty || 1);
    position.quantity = +newQty.toFixed(8);
    position.avgCost = +newCost.toFixed(6);
    state.positions[key] = position;
    state.cash = +(state.cash - charges.totalDebit).toFixed(2);
  } else {
    if (position.quantity < qty) {
      throw new Error("Not enough position to settle sell order.");
    }
    position.quantity = +(position.quantity - qty).toFixed(8);
    state.cash = +(state.cash + charges.netCredit).toFixed(2);
    if (position.quantity <= 0) {
      delete state.positions[key];
    } else {
      state.positions[key] = position;
    }
  }

  state.trades.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    orderId,
    orderType,
    timestamp: new Date().toISOString(),
    market,
    symbol,
    side,
    quantity: qty,
    price,
    gross: charges.gross,
    fee: charges.fee,
    tax: charges.tax,
    cashEffect: side === "buy" ? -charges.totalDebit : charges.netCredit,
  });
  state.trades = state.trades.slice(0, 300);
  return charges;
}

function releaseReservation(order) {
  if (order.side === "buy") {
    state.reservedCash = +(state.reservedCash - (order.reservedCash || 0)).toFixed(2);
    if (state.reservedCash < 0) state.reservedCash = 0;
  } else {
    const key = holdingKey(order.market, order.symbol);
    const next = +(getReservedQty(key) - (order.reservedQty || 0)).toFixed(8);
    if (next <= 0) {
      delete state.reservedPositions[key];
    } else {
      state.reservedPositions[key] = next;
    }
  }
}

async function processPendingOrders() {
  const openOrders = state.orders
    .filter((o) => o.status === "open" && o.type === "limit")
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

  for (const order of openOrders) {
    const quote = await getQuoteCached(order.market, order.symbol);
    const canFillBuy = order.side === "buy" && quote <= order.limitPrice;
    const canFillSell = order.side === "sell" && quote >= order.limitPrice;
    if (!canFillBuy && !canFillSell) continue;

    const fillPrice =
      order.side === "buy"
        ? Math.min(quote, order.limitPrice)
        : Math.max(quote, order.limitPrice);

    try {
      applyFill({
        market: order.market,
        symbol: order.symbol,
        side: order.side,
        qty: order.quantity,
        price: +fillPrice.toFixed(order.market === "crypto" ? 6 : 2),
        orderId: order.id,
        orderType: order.type,
      });
      releaseReservation(order);
      order.status = "filled";
      order.filledAt = new Date().toISOString();
      order.fillPrice = fillPrice;
    } catch (error) {
      releaseReservation(order);
      order.status = "rejected";
      order.rejectReason = error.message;
    }
  }
}

app.get("/api/markets", async (req, res) => {
  await processPendingOrders();
  const result = {};
  for (const market of Object.keys(MARKET_SYMBOLS)) {
    result[market] = [];
    for (const symbol of MARKET_SYMBOLS[market]) {
      const price = await getQuoteCached(market, symbol);
      result[market].push({ symbol, price });
    }
  }
  res.json(result);
});

app.post("/api/order", async (req, res) => {
  const { market, symbol, side, quantity, type = "market", limitPrice } = req.body || {};
  const qty = Number(quantity);
  const limit = Number(limitPrice);

  if (!MARKET_SYMBOLS[market] || !MARKET_SYMBOLS[market].includes(symbol)) {
    return res.status(400).json({ error: "Invalid market or symbol." });
  }
  if (!["buy", "sell"].includes(side)) {
    return res.status(400).json({ error: "Side must be buy or sell." });
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    return res.status(400).json({ error: "Quantity must be positive." });
  }
  if (!["market", "limit"].includes(type)) {
    return res.status(400).json({ error: "Type must be market or limit." });
  }
  if (type === "limit" && (!Number.isFinite(limit) || limit <= 0)) {
    return res.status(400).json({ error: "Limit price must be positive for limit order." });
  }

  const now = new Date().toISOString();
  const order = {
    id: `ord-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    createdAt: now,
    market,
    symbol,
    side,
    type,
    quantity: +qty.toFixed(8),
    limitPrice: type === "limit" ? +limit.toFixed(market === "crypto" ? 6 : 2) : null,
    status: "open",
    reservedCash: 0,
    reservedQty: 0,
  };

  if (type === "market") {
    const quote = await getQuoteCached(market, symbol);
    const slippage = MARKET_RULES[market].marketSlippage;
    const marketPrice =
      side === "buy"
        ? quote * (1 + slippage)
        : quote * (1 - slippage);
    const fillPrice = +marketPrice.toFixed(market === "crypto" ? 6 : 2);

    if (side === "buy") {
      const projected = calcCharges({ market, side, qty, price: fillPrice });
      if (availableCash() < projected.totalDebit) {
        return res.status(400).json({ error: "Not enough available cash." });
      }
    } else if (availableQty(market, symbol) < qty) {
      return res.status(400).json({ error: "Not enough available position to sell." });
    }

    try {
      applyFill({
        market,
        symbol,
        side,
        qty,
        price: fillPrice,
        orderId: order.id,
        orderType: type,
      });
      order.status = "filled";
      order.filledAt = new Date().toISOString();
      order.fillPrice = fillPrice;
      state.orders.unshift(order);
      state.orders = state.orders.slice(0, 600);
      return res.json({ ok: true, order });
    } catch (error) {
      order.status = "rejected";
      order.rejectReason = error.message;
      state.orders.unshift(order);
      state.orders = state.orders.slice(0, 600);
      return res.status(400).json({ error: error.message, order });
    }
  }

  if (side === "buy") {
    const reservation = calcCharges({ market, side, qty, price: order.limitPrice }).totalDebit;
    if (availableCash() < reservation) {
      return res.status(400).json({ error: "Not enough available cash to place limit order." });
    }
    order.reservedCash = reservation;
    state.reservedCash = +(state.reservedCash + reservation).toFixed(2);
  } else {
    const key = holdingKey(market, symbol);
    if (availableQty(market, symbol) < qty) {
      return res.status(400).json({ error: "Not enough available position to place limit sell." });
    }
    order.reservedQty = +qty.toFixed(8);
    state.reservedPositions[key] = +(getReservedQty(key) + qty).toFixed(8);
  }

  state.orders.unshift(order);
  state.orders = state.orders.slice(0, 600);
  await processPendingOrders();
  return res.json({ ok: true, order });
});

app.post("/api/trade", async (req, res) => {
  res.status(410).json({
    error: "Deprecated endpoint. Use POST /api/order with type=market instead.",
  });
});

app.get("/api/orders", async (req, res) => {
  await processPendingOrders();
  const orders = state.orders.slice(0, 100);
  res.json({ orders });
});

app.post("/api/orders/:id/cancel", (req, res) => {
  const { id } = req.params;
  const order = state.orders.find((o) => o.id === id);
  if (!order) return res.status(404).json({ error: "Order not found." });
  if (order.status !== "open") {
    return res.status(400).json({ error: "Only open orders can be cancelled." });
  }
  releaseReservation(order);
  order.status = "cancelled";
  order.cancelledAt = new Date().toISOString();
  res.json({ ok: true });
});

app.get("/api/rules", (req, res) => {
  res.json(MARKET_RULES);
});

app.get("/api/portfolio", async (req, res) => {
  await processPendingOrders();
  const positions = Object.values(state.positions);
  const enriched = [];
  let marketValue = 0;

  for (const p of positions) {
    const currentPrice = await getQuoteCached(p.market, p.symbol);
    const key = holdingKey(p.market, p.symbol);
    const reservedQty = getReservedQty(key);
    const freeQty = +(p.quantity - reservedQty).toFixed(8);
    const value = +(currentPrice * p.quantity).toFixed(2);
    const costBasis = +(p.avgCost * p.quantity).toFixed(2);
    const unrealizedPnl = +(value - costBasis).toFixed(2);
    marketValue += value;
    enriched.push({
      ...p,
      reservedQty,
      freeQty,
      currentPrice,
      value,
      costBasis,
      unrealizedPnl,
    });
  }

  const totalAsset = +(state.cash + marketValue).toFixed(2);
  const totalPnl = +(totalAsset - STARTING_CASH).toFixed(2);

  res.json({
    cash: state.cash,
    availableCash: availableCash(),
    reservedCash: state.reservedCash,
    marketValue: +marketValue.toFixed(2),
    totalAsset,
    totalPnl,
    positions: enriched,
    orders: state.orders.filter((o) => o.status === "open").slice(0, 100),
    trades: state.trades,
  });
});

app.post("/api/reset", (req, res) => {
  state.cash = STARTING_CASH;
  state.reservedCash = 0;
  state.positions = {};
  state.reservedPositions = {};
  state.trades = [];
  state.orders = [];
  quoteCache.clear();
  res.json({ ok: true });
});
function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function getMimeType(filePath) {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".json")) return "application/json; charset=utf-8";
  return "text/plain; charset=utf-8";
}

function serveStatic(req, res, pathname) {
  let target = pathname === "/" ? "/index.html" : pathname;
  const normalized = path.normalize(target).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(__dirname, "public", normalized);
  if (!filePath.startsWith(path.join(__dirname, "public"))) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      fs.readFile(path.join(__dirname, "public", "index.html"), (err2, html) => {
        if (err2) return sendJson(res, 404, { error: "Not found" });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
      });
      return;
    }
    res.writeHead(200, { "Content-Type": getMimeType(filePath) });
    res.end(data);
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function handleApi(req, res, pathname) {
  try {
    if (req.method === "GET" && pathname === "/api/markets") {
      await processPendingOrders();
      const result = {};
      for (const market of Object.keys(MARKET_SYMBOLS)) {
        result[market] = [];
        for (const symbol of MARKET_SYMBOLS[market]) {
          const price = await getQuoteCached(market, symbol);
          result[market].push({ symbol, price });
        }
      }
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && pathname === "/api/order") {
      const body = await readBody(req);
      const { market, symbol, side, quantity, type = "market", limitPrice } = body || {};
      const qty = Number(quantity);
      const limit = Number(limitPrice);
      if (!MARKET_SYMBOLS[market] || !MARKET_SYMBOLS[market].includes(symbol)) {
        return sendJson(res, 400, { error: "Invalid market or symbol." });
      }
      if (!["buy", "sell"].includes(side)) return sendJson(res, 400, { error: "Side must be buy or sell." });
      if (!Number.isFinite(qty) || qty <= 0) return sendJson(res, 400, { error: "Quantity must be positive." });
      if (!["market", "limit"].includes(type)) return sendJson(res, 400, { error: "Type must be market or limit." });
      if (type === "limit" && (!Number.isFinite(limit) || limit <= 0)) {
        return sendJson(res, 400, { error: "Limit price must be positive for limit order." });
      }

      const order = {
        id: `ord-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        createdAt: new Date().toISOString(),
        market,
        symbol,
        side,
        type,
        quantity: +qty.toFixed(8),
        limitPrice: type === "limit" ? +limit.toFixed(market === "crypto" ? 6 : 2) : null,
        status: "open",
        reservedCash: 0,
        reservedQty: 0,
      };

      if (type === "market") {
        const quote = await getQuoteCached(market, symbol);
        const slippage = MARKET_RULES[market].marketSlippage;
        const fillPrice = +(side === "buy" ? quote * (1 + slippage) : quote * (1 - slippage)).toFixed(
          market === "crypto" ? 6 : 2
        );
        if (side === "buy") {
          const projected = calcCharges({ market, side, qty, price: fillPrice });
          if (availableCash() < projected.totalDebit) return sendJson(res, 400, { error: "Not enough available cash." });
        } else if (availableQty(market, symbol) < qty) {
          return sendJson(res, 400, { error: "Not enough available position to sell." });
        }

        try {
          applyFill({ market, symbol, side, qty, price: fillPrice, orderId: order.id, orderType: type });
          order.status = "filled";
          order.filledAt = new Date().toISOString();
          order.fillPrice = fillPrice;
          state.orders.unshift(order);
          state.orders = state.orders.slice(0, 600);
          return sendJson(res, 200, { ok: true, order });
        } catch (error) {
          order.status = "rejected";
          order.rejectReason = error.message;
          state.orders.unshift(order);
          state.orders = state.orders.slice(0, 600);
          return sendJson(res, 400, { error: error.message, order });
        }
      }

      if (side === "buy") {
        const reservation = calcCharges({ market, side, qty, price: order.limitPrice }).totalDebit;
        if (availableCash() < reservation) {
          return sendJson(res, 400, { error: "Not enough available cash to place limit order." });
        }
        order.reservedCash = reservation;
        state.reservedCash = +(state.reservedCash + reservation).toFixed(2);
      } else {
        const key = holdingKey(market, symbol);
        if (availableQty(market, symbol) < qty) {
          return sendJson(res, 400, { error: "Not enough available position to place limit sell." });
        }
        order.reservedQty = +qty.toFixed(8);
        state.reservedPositions[key] = +(getReservedQty(key) + qty).toFixed(8);
      }

      state.orders.unshift(order);
      state.orders = state.orders.slice(0, 600);
      await processPendingOrders();
      return sendJson(res, 200, { ok: true, order });
    }

    if (req.method === "POST" && pathname === "/api/trade") {
      return sendJson(res, 410, { error: "Deprecated endpoint. Use POST /api/order with type=market instead." });
    }

    if (req.method === "GET" && pathname === "/api/orders") {
      await processPendingOrders();
      return sendJson(res, 200, { orders: state.orders.slice(0, 100) });
    }

    if (req.method === "POST" && pathname.startsWith("/api/orders/") && pathname.endsWith("/cancel")) {
      const id = pathname.split("/")[3];
      const order = state.orders.find((o) => o.id === id);
      if (!order) return sendJson(res, 404, { error: "Order not found." });
      if (order.status !== "open") return sendJson(res, 400, { error: "Only open orders can be cancelled." });
      releaseReservation(order);
      order.status = "cancelled";
      order.cancelledAt = new Date().toISOString();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && pathname === "/api/rules") {
      return sendJson(res, 200, MARKET_RULES);
    }

    if (req.method === "GET" && pathname === "/api/portfolio") {
      await processPendingOrders();
      const positions = Object.values(state.positions);
      const enriched = [];
      let marketValue = 0;
      for (const p of positions) {
        const currentPrice = await getQuoteCached(p.market, p.symbol);
        const key = holdingKey(p.market, p.symbol);
        const reservedQty = getReservedQty(key);
        const freeQty = +(p.quantity - reservedQty).toFixed(8);
        const value = +(currentPrice * p.quantity).toFixed(2);
        const costBasis = +(p.avgCost * p.quantity).toFixed(2);
        const unrealizedPnl = +(value - costBasis).toFixed(2);
        marketValue += value;
        enriched.push({ ...p, reservedQty, freeQty, currentPrice, value, costBasis, unrealizedPnl });
      }
      const totalAsset = +(state.cash + marketValue).toFixed(2);
      const totalPnl = +(totalAsset - STARTING_CASH).toFixed(2);
      return sendJson(res, 200, {
        cash: state.cash,
        availableCash: availableCash(),
        reservedCash: state.reservedCash,
        marketValue: +marketValue.toFixed(2),
        totalAsset,
        totalPnl,
        positions: enriched,
        orders: state.orders.filter((o) => o.status === "open").slice(0, 100),
        trades: state.trades,
      });
    }

    if (req.method === "POST" && pathname === "/api/reset") {
      state.cash = STARTING_CASH;
      state.reservedCash = 0;
      state.positions = {};
      state.reservedPositions = {};
      state.trades = [];
      state.orders = [];
      quoteCache.clear();
      return sendJson(res, 200, { ok: true });
    }

    return false;
  } catch (error) {
    return sendJson(res, 500, { error: error.message || "Internal error" });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;
  if (pathname.startsWith("/api/")) {
    const handled = await handleApi(req, res, pathname);
    if (handled === false) sendJson(res, 404, { error: "API not found" });
    return;
  }
  serveStatic(req, res, pathname);
});

server.listen(PORT, () => {
  console.log(`Stock simulation running on http://localhost:${PORT}`);
});
