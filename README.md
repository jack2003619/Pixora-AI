# Pixora AI

A standalone browser-based image text editor starter project.

## Current preview features
- Upload JPG, PNG, or WebP images (up to 15 MB).
- OCR text detection in the browser using Tesseract.js.
- Edit detected text layers, font, size, color, alignment, and position.
- Add and delete text layers.
- Export the edited canvas as PNG.
- Responsive desktop and mobile interface.

## Run locally
Open `index.html` in a modern browser, or serve this folder with any static web server.

## Deploy
This is a static website and can be deployed with GitHub Pages, Render Static Site, Netlify, or Cloudflare Pages. Publish the repository root.

## Important implementation notes
- OCR is performed in the user's browser; OCR language data is downloaded from the Tesseract CDN on first use.
- The current cover-color patch is a basic approximation, not AI inpainting/background reconstruction.
- Account registration, cloud storage, payment processing, premium entitlements, and admin controls are not implemented in this initial frontend.
- Never use this editor to falsify receipts, bank statements, identity documents, or official records.
