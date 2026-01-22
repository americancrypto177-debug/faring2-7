import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import Stripe from "stripe";
import pg from "pg";

dotenv.config();

const app = express();
app.disable("x-powered-by");

// --- ENV helpers ---
const must = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing required env: ${k}`);
  return v;
};

const NODE_ENV = process.env.NODE_ENV || "production";
const CORS_ORIGINS = (process.env.CORS_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);

const SITE_URLS = {
  forrorandi: process.env.SITE_FORRORANDI_URL || "",
  szerelmesszivek: process.env.SITE_SZERELMESSZIVEK_URL || ""
};

const STRIPE_SECRET_KEY = must("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = must("STRIPE_WEBHOOK_SECRET");
const DATABASE_URL = must("DATABASE_URL");

const stripe = new Stripe(STRIPE_SECRET_KEY, { apiVersion: "2024-06-20" });
const { Pool } = pg;
const pool = new Pool({ connectionString: DATABASE_URL });

// --- CORS ---
app.use(cors({
  origin: function(origin, cb) {
    // allow non-browser tools
    if (!origin) return cb(null, true);
    if (CORS_ORIGINS.length === 0) return cb(null, true);
    if (CORS_ORIGINS.includes(origin)) return cb(null, true);
    return cb(new Error("CORS blocked"), false);
  },
  credentials: true
}));

// Stripe webhook needs raw body
app.post("/v1/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    const sig = req.headers["stripe-signature"];
    event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      const meta = session.metadata || {};
      const site = meta.site;
      const userId = meta.userId;
      const credits = parseInt(meta.credits || "0", 10);

      if (site && userId && Number.isFinite(credits) && credits > 0) {
        await addCredits({ site, userId, credits, sessionId: session.id });
      }
    }
    res.json({ received: true });
  } catch (err) {
    console.error("Webhook handling error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Normal JSON for others
app.use(express.json({ limit: "1mb" }));

// --- Health ---
app.get("/health", (req, res) => res.json({ ok: true, env: NODE_ENV }));

// --- Redirect endpoints ---
app.get("/stripe/success", (req, res) => {
  const site = (req.query.site || "").toString();
  const target = SITE_URLS[site] || SITE_URLS.forrorandi || "/";
  res.redirect(302, target);
});
app.get("/stripe/cancel", (req, res) => {
  const site = (req.query.site || "").toString();
  const target = SITE_URLS[site] || SITE_URLS.forrorandi || "/";
  res.redirect(302, target);
});

// --- Packages: no manual priceId needed ---
app.get("/v1/packages", async (req, res) => {
  try {
    const site = (req.query.site || "").toString();
    if (!isSite(site)) return res.status(400).json({ ok: false, error: "Invalid site" });

    const pkgs = await ensurePackages(site);
    res.json({ ok: true, site, packages: pkgs });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// --- Create checkout session ---
app.post("/v1/stripe/create-checkout", async (req, res) => {
  try {
    const { site, userId, credits } = req.body || {};
    if (!isSite(site)) return res.status(400).json({ ok: false, error: "Invalid site" });
    if (!userId || typeof userId !== "string") return res.status(400).json({ ok: false, error: "Missing userId" });

    const c = Number(credits);
    if (!Number.isFinite(c)) return res.status(400).json({ ok: false, error: "Invalid credits" });

    const pkgs = await ensurePackages(site);
    const chosen = pkgs.find(p => p.credits === c);
    if (!chosen) return res.status(400).json({ ok: false, error: "Unknown package credits" });

    const successUrl = `${publicBase(req)}/stripe/success?site=${encodeURIComponent(site)}`;
    const cancelUrl  = `${publicBase(req)}/stripe/cancel?site=${encodeURIComponent(site)}`;

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [{ price: chosen.priceId, quantity: 1 }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata: {
        site,
        userId,
        credits: String(chosen.credits)
      }
    });

    res.json({ ok: true, url: session.url });
  } catch (err) {
    console.error(err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// --- Simple credits check (teszthez) ---
app.get("/v1/credits", async (req, res) => {
  try {
    const site = (req.query.site || "").toString();
    const userId = (req.query.userId || "").toString();
    if (!isSite(site)) return res.status(400).json({ ok: false, error: "Invalid site" });
    if (!userId) return res.status(400).json({ ok: false, error: "Missing userId" });

    const { rows } = await pool.query(
      "SELECT credits FROM user_credits WHERE site=$1 AND user_id=$2",
      [site, userId]
    );
    res.json({ ok: true, site, userId, credits: rows[0]?.credits || 0 });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// --- Helpers ---
function isSite(site) {
  return site === "forrorandi" || site === "szerelmesszivek";
}

function publicBase(req) {
  const envBase = process.env.PUBLIC_BASE_URL;
  if (envBase) return envBase.replace(/\/+$/, "");
  const proto = (req.headers["x-forwarded-proto"] || "https").toString();
  const host = (req.headers["x-forwarded-host"] || req.headers.host).toString();
  return `${proto}://${host}`;
}

// Default packages (you can change amounts later in Stripe Dashboard by creating new prices)
// Backend will pick the newest active price for each credits tier.
const DEFAULT_TIERS = [
  { credits: 100,  amountHuf: 3000 },
  { credits: 200,  amountHuf: 6000 },
  { credits: 400,  amountHuf: 10000 },
  { credits: 600,  amountHuf: 12000 },
  { credits: 1000, amountHuf: 16000 },
  { credits: 1500, amountHuf: 20000 }
];

async function ensureDb() {
  // create table if not exists
  await pool.query(`
    CREATE TABLE IF NOT EXISTS user_credits (
      site TEXT NOT NULL,
      user_id TEXT NOT NULL,
      credits INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (site, user_id)
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credit_purchases (
      id BIGSERIAL PRIMARY KEY,
      site TEXT NOT NULL,
      user_id TEXT NOT NULL,
      credits INTEGER NOT NULL,
      stripe_session_id TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function addCredits({ site, userId, credits, sessionId }) {
  // idempotent by unique sessionId
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const ins = await client.query(
      "INSERT INTO credit_purchases(site,user_id,credits,stripe_session_id) VALUES ($1,$2,$3,$4) ON CONFLICT (stripe_session_id) DO NOTHING RETURNING id",
      [site, userId, credits, sessionId]
    );
    if (ins.rowCount === 0) {
      await client.query("ROLLBACK");
      return;
    }
    await client.query(
      `INSERT INTO user_credits(site,user_id,credits) VALUES ($1,$2,$3)
       ON CONFLICT (site,user_id) DO UPDATE SET credits=user_credits.credits + EXCLUDED.credits, updated_at=NOW()`,
      [site, userId, credits]
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

async function ensurePackages(site) {
  // For each tier we want a product/price. If none exists, create.
  // If multiple prices exist, pick newest active one.
  const out = [];
  for (const tier of DEFAULT_TIERS) {
    const { credits, amountHuf } = tier;
    const productName = `${site.toUpperCase()} kredit ${credits}`;
    // Find product by name (stable & simple)
    const products = await stripe.products.search({
      query: `name:'${escapeSearch(productName)}' AND active:'true'`,
      limit: 5
    });

    let product = products.data.find(p => p.name === productName);
    if (!product) {
      product = await stripe.products.create({
        name: productName,
        metadata: { site, credits: String(credits) }
      });
    }

    // List prices for product, active only
    const prices = await stripe.prices.list({ product: product.id, active: true, limit: 100 });
    // Pick newest active price (Stripe returns sorted by created desc? not guaranteed; we sort)
    const sorted = [...prices.data].sort((a,b) => (b.created || 0) - (a.created || 0));
    let price = sorted[0];

    if (!price) {
      price = await stripe.prices.create({
        product: product.id,
        currency: "huf",
        unit_amount: amountHuf,
        metadata: { site, credits: String(credits) }
      });
    }

    out.push({
      name: `${credits} kredit`,
      credits,
      amountHuf: price.unit_amount ?? amountHuf,
      priceId: price.id
    });
  }
  return out;
}

function escapeSearch(s) {
  // Stripe search query escaping for single quotes
  return s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

// --- start ---
const PORT = process.env.PORT || 3000;

ensureDb()
  .then(() => {
    app.listen(PORT, () => console.log(`Server listening on :${PORT}`));
  })
  .catch((err) => {
    console.error("Startup error:", err);
    process.exit(1);
  });
