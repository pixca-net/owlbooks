# OwlBooks

Universal PDF reader, editorial Book Text mode, reading tracker, and in-browser neural Read Aloud (Piper VITS ONNX/WASM) — synced to your own Google Drive (`OwlBooks/library.json` + PDFs).

## Setup

1. Create a Google Cloud OAuth 2.0 **Web application** Client ID with:
   - **Google Drive API** enabled
   - Scope: `https://www.googleapis.com/auth/drive.file`
   - Authorized JavaScript origins: `https://owlbooks.pages.dev` (and `http://localhost:5173` for local dev)
2. Set `VITE_GOOGLE_CLIENT_ID` in Cloudflare Pages / Workers Builds environment variables (or `.env.local` for local dev).

## Development

```bash
npm install
npm run dev
```

## Build & Test

```bash
npm run build
npm test
```
