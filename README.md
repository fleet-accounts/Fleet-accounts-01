# FleetAccount — your own server (Render free)

This is the standalone FleetAccount app. No Muse name, no top bar.
Login screen shows only **FleetAccount**. After login, each company sees
its own company name.

**Free plan truth:** Render free server sleeps after 15 minutes of no use.
First open after sleep takes about 1 minute, then it is fast.
Your data is NOT on Render — it is in a free Neon database, so sleep or
redeploy does not delete anything.

---

## Step 1 — Free database (Neon) — 3 minutes

1. Open https://neon.tech → **Sign up** (use your email or Google).
2. Create a project. Name: `fleetaccount`. Region: pick the nearest
   (e.g. AWS ap-south-1 Mumbai or eu-central-1 Frankfurt).
3. On the project page, find **Connection string** and copy it.
   It looks like: `postgresql://user:password@ep-xxxx.aws.neon.tech/neondb?sslmode=require`
4. Keep it private. This is your database password. Do not send it to anyone.

## Step 2 — Put the code on GitHub — 5 minutes

Render reads the app code from GitHub.

1. Open https://github.com → **Sign up** if you have no account.
2. Click **+** (top right) → **New repository**. Name: `fleetaccount`. Keep it **Private**. Create.
3. Click **uploading an existing file** and upload ALL files from this
   `fleetaccount-server` folder **except** `node_modules` and `data.db`
   (you do not need them). Make sure `public/index.html` stays inside the
   `public` folder.
4. Click **Commit changes**.

## Step 3 — Create the Render service — 3 minutes

1. Open https://dashboard.render.com (your account is already created).
2. Click **New +** → **Web Service**.
3. Connect GitHub and select the `fleetaccount` repository.
4. Settings:
   - Name: `fleetaccount`
   - Runtime: **Node**
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: **Free**
5. Scroll to **Environment Variables** → **Add Environment Variable**:
   - Key: `DATABASE_URL`
   - Value: paste the Neon connection string from Step 1.
6. Click **Create Web Service**. Wait until it says **Live**
   (first build takes a few minutes).
7. Your app link is at the top, like `https://fleetaccount.onrender.com`.

> Easier alternative: **New + → Blueprint**, select the repo — `render.yaml`
> fills the settings for you. It will still ask for `DATABASE_URL`.

## Step 4 — First setup (one time)

1. Open your Render link. First open may take ~1 minute (server waking).
2. You will see **First setup**. Company name is already
   "Obaid Al Mansoori". Type the **Owner name + PIN** and
   **Admin name + PIN** (you choose the PINs), and your phone number.
3. Tap **Create**. It shows your **Company Code** — note it down.
4. Login: leave Company Code **blank**, type Admin name + PIN.
   (Your company is Company 1, lifetime active, never expires.)
5. Add your staff (Staff → + Add Staff, set each person's PIN),
   vehicles (Vehicle List → + Add Vehicle, upload mulkiya/insurance docs).

## How other companies join (your business)

- They open the same link → **Register Company** → they get a Company Code
  and a **15-day free demo**.
- You see **"New company registered"** on Home and in
  **Profile → Companies** (red NEW badge), with their phone number.
- After demo, their app locks. When they pay you **AED 99/month** (cash /
  bank — no payment gateway), open Profile → Companies and tap
  **1 Month** / **1 Year** / **Lifetime**. Only Company 1 Owner/Admin
  can see this page.
- Each company's data is separate. One company can never see another's.

## Daily use notes

- **Access Control** (Profile, Admin only): tap a person, tick what they
  can see/edit. All access is with Admin.
- Driver enters trip From → To; Admin/Manager approves with the rate in
  Dashboard → Approve. Driver sees trip cash only at month-end.
- Reports (Profile → Reports): Monthly / Daily / Salary Slip Excel,
  WhatsApp daily report. Driver has no Reports.
- Language: English / हिन्दी / தமிழ் in Profile → Language.
- Take a Monthly Excel backup regularly and keep it safe.

## Later, when you buy the domain

1. Buy `fleetaccountapp.com` (Cloudflare, ~AED 41/year).
2. Render → your service → **Settings → Custom Domains** → add the domain
   and follow the DNS steps shown. HTTPS is automatic and free.
3. The APK only needs its URL changed to the new domain.

## For developers

- `npm start` — run (uses SQLite `data.db` locally if `DATABASE_URL` unset).
- `npm test` — smoke test (setup, register, login, trip, vehicle, isolation).
- One dependency: `pg`. PINs are scrypt-hashed. Sessions are hashed tokens
  in httpOnly cookies. All queries are scoped by `company_id` server-side.
- Data model: whole app state as one JSONB row in Postgres
  (`fleetaccount_kv`), serialized writes — fine for dozens of small
  companies on one free instance; split into tables before large scale.
- Documents/photos are stored as data URLs in the database (max ~2MB each,
  images auto-resized in the browser). Watch Neon free storage (0.5GB);
  move documents to object storage when it grows.
