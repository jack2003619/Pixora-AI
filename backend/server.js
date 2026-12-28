import express from "express";
import cors from "cors";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { MongoClient, ObjectId } from "mongodb";
import { rateLimit } from "express-rate-limit";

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
app.get("/healthz", (_req,res) => res.json({ ok: true, service: "pixora-api" }));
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
app.use((err,_req,res,_next) => { console.error(err); res.status(500).json({ error: "Unexpected server error" }); });
const port = Number(process.env.PORT || 10000);
app.listen(port, "0.0.0.0", () => console.log("Pixora API listening on " + port));
