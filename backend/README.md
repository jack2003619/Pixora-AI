# Pixora AI API

Node.js API for Pixora AI accounts and USDT TRC20 Premium payments.

## Required Render environment variables
- MONGODB_URI: private MongoDB Atlas connection string for the pixora_ai database.
- JWT_SECRET: long random secret (32+ bytes).
- TRON_WALLET_ADDRESS: public TRON mainnet receiving address.
- ALLOWED_ORIGINS: comma-separated frontend origins.
- TRONGRID_API_KEY: optional TronGrid API key for production reliability.

## Payment verification
The customer creates a 30-minute payment request, sends the exact USDT TRC20 amount, then submits the transaction hash. The server checks confirmed Transfer events for the official TRON USDT contract, destination wallet and exact amount before granting Premium. No private key is stored or needed.

Plans: 30 USDT / 30 days, 150 USDT / 180 days, 200 USDT / 365 days.

Never expose MONGODB_URI or JWT_SECRET in frontend code.
