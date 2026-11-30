# Amount Calculator (PC & Mobile Synced)

A lightweight amount tracker accessible from both PC and mobile browsers, backed by PostgreSQL for persistent storage on Render.

## Deploying on Render

1. **Create a free PostgreSQL database** (for example on [Neon](https://neon.tech) or [Supabase](https://supabase.com), or Render PostgreSQL) and copy the connection string (`DATABASE_URL`).
   - Note: Render's free PostgreSQL expires after 30 days; an external free Postgres like Neon stays active.
2. **Push this folder to a GitHub repository.**
3. **Create a Web Service on [Render](https://render.com):**
   - Connect your GitHub repo (Render will automatically detect `render.yaml`, or set **Build Command** to `npm install` and **Start Command** to `npm start`).
   - Add Environment Variables in Render:
     - `DATABASE_URL`: your PostgreSQL connection string.
     - `APP_PIN` *(optional)*: set a numeric/text PIN if you want to lock access to your tracker.
4. **Open your Render URL** on your PC and mobile phone (you can also "Add to Home Screen" on iOS/Android for an app-like experience).

## Running Locally

```bash
npm install
npm start
```

Without `DATABASE_URL`, the server stores data locally in `data.local.json` for testing.
