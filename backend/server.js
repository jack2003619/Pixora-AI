import express from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { MongoClient, ObjectId } from "mongodb";
import { rateLimit } from "express-rate-limit";
import multer from "multer";

const app = express();
app.set("trust proxy", 1);
app.use(cors({ origin: (process.env.ALLOWED_ORIGINS || "https://pixora-ai-mos4.onrender.com").split(",").map(x => x.trim()), methods: ["GET","POST"], allowedHeaders: ["Content-Type","Authorization"] }));
app.use(express.json({ limit: "32kb" }));
app.use("/api/auth", rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false }));
app.use("/api/payments", rateLimit({ windowMs: 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false }));

const { MONGODB_URI, JWT_SECRET, TRON_WALLET_ADDRESS, TRONGRID_API_KEY } = process.env;
if (!MONGODB_URI || !JWT_SECRET || !TRON_WALLET_ADDRESS) throw new Error("Missing required environment variables");
if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(TRON_WALLET_ADDRESS)) throw new Error("TRON_WALLET_ADDRESS is not a valid-looking TRON address");

const client = new MongoClient(MONGODB_URI);
await client.connect();
const db = client.db("pixora_ai");
const users = db.collection("users");
const payments = db.collection("payments");
await Promise.all([
  users.createIndex({ email: 1 }, { unique: true }),
  payments.createIndex({ paymentId: 1 }, { unique: true }),
  payments.createIndex({ txHash: 1 }, { unique: true, sparse: true }),
  payments.createIndex({ userId: 1, createdAt: -1 })
]);

const plans = {
  month: { label: "1 Month", amount: 30, days: 30 },
  six_months: { label: "6 Months", amount: 150, days: 180 },
  year: { label: "1 Year", amount: 200, days: 365 }
};
const TOKEN_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const auth = (req,res,next) => {
  try {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ error: "Sign in required" });
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch { return res.status(401).json({ error: "Session expired. Sign in again." }); }
};
const safeUser = u => ({ id: u._id.toString(), email: u.email, premiumUntil: u.premiumUntil || null, isPremium: !!u.premiumUntil && new Date(u.premiumUntil) > new Date() });
app.get("/healthz", (_req,res) => res.json({ ok: true, service: "pixora-api", aiConfigured: !!process.env.OPENAI_API_KEY }));

const aiUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.mimetype)) return cb(new Error("Upload a PNG, JPG or WebP image"));
    cb(null, true);
  }
});
const aiLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, keyGenerator: req => String(req.user.sub), standardHeaders: true, legacyHeaders: false });
app.post("/api/ai/complete", auth, aiLimiter, aiUpload.single("image"), async (req, res) => {
  try {
    if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: "AI editing is not configured on the server" });
    if (!req.file) return res.status(400).json({ error: "Upload an image to edit" });
    let edits;
    try { edits = JSON.parse(String(req.body.edits || "[]")); } catch { return res.status(400).json({ error: "Invalid text edit data" }); }
    if (!Array.isArray(edits) || edits.length < 1 || edits.length > 80) return res.status(400).json({ error: "Select at least one text layer to complete (maximum 80)" });
    const clean = [];
    for (const item of edits) {
      const from = String(item.from || "").slice(0, 240);
      const to = String(item.to || "").slice(0, 240);
      const box = Array.isArray(item.bbox) ? item.bbox.map(Number) : [];
      if (!to.trim() || box.length !== 4 || box.some(v => !Number.isFinite(v) || v < 0 || v > 1)) continue;
      clean.push({ from, to, bbox: box.map(v => Math.round(v * 1000) / 10) });
    }
    if (!clean.length) return res.status(400).json({ error: "No valid text layers were provided" });
    const instructions = clean.map((e, i) => `${i + 1}. Original text: "${e.from || "(not provided)"}"; replacement text: "${e.to}"; bounding box as percentages [left, top, width, height]: [${e.bbox.join(", ")}].`).join("\n");
    const prompt = `Carefully edit the supplied image. Make ONLY the text substitutions listed below, in their specified bounding boxes. For every replacement, reproduce the source text's visual appearance as closely as possible: same typeface character, font weight, italic/slant, approximate point size, letter spacing, line spacing, alignment, text color, anti-aliasing, perspective, lighting and texture. Remove the old lettering cleanly and reconstruct the real background behind it; do not use flat rectangular cover patches. Keep the full composition, dimensions/aspect ratio, objects, faces, logos, colors and every unrelated pixel unchanged. Do not add new text or decorations. If an item has no original text, place the replacement only inside its box and match the surrounding typography. If the image appears to be a receipt, bank/financial statement, identity document, passport, license, government record, certificate or other official record, do not alter it; return the image unchanged.\n\nRequested text edits (coordinates are percentages of image width/height):\n${instructions}\n\nReturn one clean edited image, preserving the original aspect ratio.`;
    const form = new FormData();
    form.append("model", process.env.OPENAI_IMAGE_MODEL || "gpt-image-2.6-flare");
    form.append("image[]", new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname || "pixora-source.png");
    form.append("prompt", prompt);
    form.append("quality", "high");
    form.append("size", "auto");
    form.append("output_format", "png");
    const response = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY },
      body: form,
      signal: AbortSignal.timeout(180000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error("OpenAI image edit failed:", response.status, payload.error?.code || payload.error?.type || "unknown");
      return res.status(response.status === 429 ? 429 : 502).json({ error: response.status === 429 ? "AI usage limit reached. Check your OpenAI billing or try later." : "AI image editing failed. Check that your API project has image generation access and try again." });
    }
    const image = payload.data?.[0]?.b64_json;
    if (!image) return res.status(502).json({ error: "AI returned no edited image. Please try again." });
    res.json({ imageDataUrl: "data:image/png;base64," + image, model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2.6-flare" });
  } catch (e) {
    if (e.name === "TimeoutError" || e.name === "AbortError") return res.status(504).json({ error: "AI editing took too long. Please try again with a smaller image." });
    console.error("AI completion error:", e.message);
    res.status(500).json({ error: "Could not complete the image with AI. Please try again." });
  }
});

app.get("/api/plans", (_req,res) => res.json({ currency: "USDT", network: "TRC20", plans }));
app.post("/api/auth/register", async (req,res) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return res.status(400).json({ error: "Enter a valid email address" });
    if (password.length < 10 || password.length > 72) return res.status(400).json({ error: "Password must be 10–72 characters" });
    const passwordHash = await bcrypt.hash(password, 12);
    const now = new Date();
    const result = await users.insertOne({ email, passwordHash, createdAt: now, premiumUntil: null });
    const token = jwt.sign({ sub: result.insertedId.toString(), email }, JWT_SECRET, { expiresIn: "7d" });
    res.status(201).json({ token, user: safeUser({ _id: result.insertedId, email }) });
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({ error: "An account with this email already exists" });
    console.error(e); res.status(500).json({ error: "Could not create account" });
  }
});
app.post("/api/auth/login", async (req,res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const user = await users.findOne({ email });
  if (!user || !await bcrypt.compare(String(req.body.password || ""), user.passwordHash)) return res.status(401).json({ error: "Incorrect email or password" });
  const token = jwt.sign({ sub: user._id.toString(), email }, JWT_SECRET, { expiresIn: "7d" });
  res.json({ token, user: safeUser(user) });
});
app.get("/api/auth/me", auth, async (req,res) => {
  const user = await users.findOne({ _id: new ObjectId(req.user.sub) }, { projection: { passwordHash: 0 } });
  if (!user) return res.status(404).json({ error: "Account not found" });
  res.json({ user: safeUser(user) });
});
app.post("/api/payments/create", auth, async (req,res) => {
  const plan = plans[req.body.plan];
  if (!plan) return res.status(400).json({ error: "Choose a valid Premium plan" });
  const now = new Date(), paymentId = "PX" + Date.now().toString().slice(-10) + Math.floor(Math.random()*900+100);
  const doc = { paymentId, userId: new ObjectId(req.user.sub), planKey: req.body.plan, planLabel: plan.label, amount: plan.amount, currency: "USDT", network: "TRC20", tokenContract: TOKEN_CONTRACT, recipient: TRON_WALLET_ADDRESS, status: "pending", createdAt: now, expiresAt: new Date(now.getTime()+30*60*1000), txHash: null };
  await payments.insertOne(doc);
  res.status(201).json({ paymentId, plan: plan.label, amount: plan.amount, currency: "USDT", network: "TRC20", recipient: TRON_WALLET_ADDRESS, tokenContract: TOKEN_CONTRACT, expiresAt: doc.expiresAt });
});
async function fetchTransfer(txHash) {
  const headers = { accept: "application/json" };
  if (TRONGRID_API_KEY) headers["TRON-PRO-API-KEY"] = TRONGRID_API_KEY;
  const url = new URL("https://api.trongrid.io/v1/transactions/" + encodeURIComponent(txHash) + "/events");
  url.searchParams.set("only_confirmed", "true");
  url.searchParams.set("event_name", "Transfer");
  url.searchParams.set("limit", "200");
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw new Error("TRON explorer temporarily unavailable");
  const body = await response.json();
  return (body.data || []).filter(e => e.contract_address === TOKEN_CONTRACT || e.token_info?.address === TOKEN_CONTRACT);
}
app.post("/api/payments/verify", auth, async (req,res) => {
  const paymentId = String(req.body.paymentId || "");
  const txHash = String(req.body.txHash || "").trim().replace(/^0x/i, "");
  if (!/^[a-fA-F0-9]{64}$/.test(txHash)) return res.status(400).json({ error: "Enter a valid 64-character transaction hash" });
  const payment = await payments.findOne({ paymentId, userId: new ObjectId(req.user.sub) });
  if (!payment) return res.status(404).json({ error: "Payment request not found" });
  if (payment.status === "confirmed") return res.json({ status: "confirmed", message: "This payment is already confirmed" });
  if (payment.status !== "pending" || payment.expiresAt < new Date()) {
    await payments.updateOne({ _id: payment._id, status: "pending" }, { $set: { status: "expired" } });
    return res.status(400).json({ error: "Payment request expired. Create a new payment request." });
  }
  const prior = await payments.findOne({ txHash });
  if (prior) return res.status(409).json({ error: "This transaction hash has already been used" });
  let events;
  try { events = await fetchTransfer(txHash); } catch (e) { return res.status(502).json({ error: e.message }); }
  const transfer = events.find(e => {
    const r = e.result || {};
    const to = String(r.to || "").toLowerCase();
    const value = String(r.value || "");
    return to === payment.recipient.toLowerCase() && value === String(payment.amount * 1_000_000);
  });
  if (!transfer) return res.status(400).json({ error: "Confirmed USDT TRC20 transfer to the Pixora wallet for the exact amount was not found. Check the network, amount and transaction hash." });
  const claimed = await payments.updateOne({ _id: payment._id, status: "pending", txHash: null }, { $set: { txHash, status: "confirmed", confirmedAt: new Date(), chainEvent: transfer.event_index ?? null } });
  if (!claimed.modifiedCount) return res.status(409).json({ error: "Payment has already been processed or changed" });
  const user = await users.findOne({ _id: payment.userId });
  const base = user.premiumUntil && new Date(user.premiumUntil) > new Date() ? new Date(user.premiumUntil) : new Date();
  const premiumUntil = new Date(base.getTime() + plans[payment.planKey].days * 86400000);
  await users.updateOne({ _id: payment.userId }, { $set: { premiumUntil, updatedAt: new Date() } });
  res.json({ status: "confirmed", premiumUntil, message: "Payment verified. Premium is now active." });
});
app.get("/api/payments/history", auth, async (req,res) => {
  const rows = await payments.find({ userId: new ObjectId(req.user.sub) }, { projection: { _id: 0, txHash: 1, paymentId: 1, planLabel: 1, amount: 1, currency: 1, status: 1, createdAt: 1, expiresAt: 1, confirmedAt: 1 } }).sort({ createdAt: -1 }).limit(30).toArray();
  res.json({ payments: rows });
});
app.use((err,_req,res,_next) => { if (err?.name === "MulterError") return res.status(err.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Image must be 15 MB or smaller" : "Invalid image upload" }); if (err?.message === "Upload a PNG, JPG or WebP image") return res.status(400).json({ error: err.message }); console.error(err); res.status(500).json({ error: "Unexpected server error" }); });
const port = Number(process.env.PORT || 10000);
app.listen(port, "0.0.0.0", () => console.log("Pixora API listening on " + port));
