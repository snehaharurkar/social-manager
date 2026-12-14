# SocialManager · Multi-Tenant Social & AI Automation SaaS

A self-hosted, multi-tenant social media, messaging, and AI automation SaaS platform powered by PostgreSQL, Node.js/Express, pg-boss background workers, and React 19 + TypeScript + Tailwind CSS.

---

## Key SaaS & Security Capabilities

- **Public Self-Registration & Workspace Isolation**: Anyone can register at `/register`; each user gets their own isolated private workspace inside an ACID PostgreSQL transaction with `owner` privileges in that workspace (never global super-admin).
- **Email Verification & Password Recovery**: Cryptographically random, SHA-256 hashed, single-use tokens for email verification (`60m` TTL) and password recovery (`20m` TTL) delivered over SMTP via Nodemailer.
- **Argon2id Password Hashing**: Passwords are hashed with Argon2id (`memoryCost: 65536`, `timeCost: 3`); legacy `scrypt$` hashes are transparently upgraded on login.
- **Hardened Session & CSRF Protection**: HttpOnly `SameSite=Lax` cookies (`Secure` on HTTPS / `COOKIE_SECURE=true`), `sm_csrf` token verification on cookie-authenticated mutations, session rotation on login/workspace switch, 24h standard vs 30-day Remember-Me persistent sessions, and automatic session invalidation on password reset/change.
- **Brute-Force Protection & Enumeration Prevention**: Persistent PostgreSQL rate limiting across registration, login, and recovery endpoints, progressive delays, temporary lockouts, and generic authentication responses.
- **Role-Based Access Control (RBAC)**: Workspace **Owner** (`owner`), **Workspace Admin** (`admin`), **Workspace Member** (`member` / `operator`), and **Viewer** (`viewer`), plus an isolated Global Super-Admin flag (`is_super_admin`) bootstrapped exclusively via environment configuration or protected CLI command.

---

## 1. First-Time Installation

### Prerequisites
- **Git**
- **Node.js 22.5+**
- **PostgreSQL 15+** (either via **Docker Desktop** or a local/remote PostgreSQL server)

### Option A: Windows Guided Setup (`setup.bat`)
1. Clone the repository:
   ```bat
   git clone <your-repository-url>
   cd social-manager
   ```
2. Run `setup.bat` to generate `.env` secrets, start/verify PostgreSQL, run `npm run db:migrate`, and build the frontend.
3. Run `start.bat` to start the Express backend and background worker, then open `http://localhost:5000`.

### Option B: Manual Setup (macOS / Linux / Windows)
1. Install dependencies and build the frontend:
   ```bash
   npm install
   npm run build
   ```
2. Copy `.env.example` to `.env` (never commit `.env`!):
   ```bash
   cp .env.example .env
   ```
3. Generate 32-byte hex secrets for `SOCIALMANAGER_MASTER_KEY`, `AUTH_JWT_SECRET`, and `OAUTH_STATE_SECRET`:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
4. Configure `DATABASE_URL` in `.env` and apply database migrations:
   ```bash
   npm run db:migrate
   ```
5. Start the API server and background worker in separate terminals:
   ```bash
   npm start
   npm run worker
   ```

---

## 2. Docker Setup (Fresh Install & Safe Upgrades)

### PostgreSQL-Only Container (Default with `setup.bat` / `start.bat`)
```bash
docker compose up -d postgres
npm run db:migrate
npm start
npm run worker
```

### Full Containerized Stack (Postgres + App + Worker)
1. Ensure `.env` exists with `POSTGRES_PASSWORD`, `SOCIALMANAGER_MASTER_KEY`, `AUTH_JWT_SECRET`, `OAUTH_STATE_SECRET`, and `SMTP_*` values.
2. Start the full stack:
   ```bash
   docker compose --profile full up -d --build
   ```
3. On a fresh Docker installation, open `http://localhost:5000/register` to register the first user and automatically provision their private workspace.

> **Upgrading Existing Installations Safely:**
> - Migrations (`server/db/migrator.js`) are additive and tracked in `schema_migrations`.
> - Existing data, workspaces, channels, posts, and Docker volumes (`socialmanager_pgdata`) are preserved.
> - **Never** run `docker compose down -v` or drop PostgreSQL schemas unless intentionally wiping data.
> - To upgrade an existing install: pull new code, rebuild (`npm run build` or `docker compose --profile full up -d --build`), and run `npm run db:migrate` (automatic inside Docker app/worker entrypoints). Pre-existing users are safely preserved with `email_verified = TRUE`.

---

## 3. Environment Variables Reference

See [`.env.example`](.env.example) for the complete placeholder template.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection string (primary datastore) |
| `SOCIALMANAGER_MASTER_KEY` | 64-char hex AES-256-GCM key for encrypted channel/API credentials |
| `AUTH_JWT_SECRET` | Secret for signing session JWTs (required in production) |
| `OAUTH_STATE_SECRET` | HMAC secret for OAuth CSRF state tokens (required in production) |
| `AUTH_REQUIRED` | Enforces authentication (`true` always enforced in `NODE_ENV=production`) |
| `COOKIE_SECURE` | Set `true` in production HTTPS deployments |
| `ALLOWED_ORIGINS` | Comma-separated CORS origin allowlist |
| `CLIENT_APP_URL` | Public URL of the frontend (used in verification & password reset links) |
| `BACKEND_PUBLIC_URL` | Public URL of the backend API |

---

## 4. Transactional Email Provider Configuration (SMTP)

Email verification and password recovery use `nodemailer` configured via environment variables:

```env
SMTP_HOST=smtp.yourprovider.com
SMTP_PORT=587
SMTP_SECURE=false
SMTP_USER=apikey-or-username
SMTP_PASS=your-smtp-password
SMTP_FROM="SocialManager <no-reply@yourdomain.com>"
```

- **Production**: `SMTP_HOST`, `SMTP_USER`/`SMTP_PASS`, and `SMTP_FROM` must be configured so verification and password reset emails deliver reliably. If SMTP delivery fails or credentials are missing, SocialManager reports the failure honestly and never pretends an email was sent.
- **Development (`NODE_ENV=development`)**: If `SMTP_HOST` is omitted, verification and password-reset URLs are printed in the local server console logs for local testing while the API accurately reports `smtpConfigured: false`.

---

## 5. Registration, Email Verification & Password Recovery

- **Registration (`POST /api/auth/register` / `/register`)**:
  - Validates full name, unique email address, and password strength (`10+` chars, uppercase, lowercase, number, special char).
  - Atomically creates the user, a private workspace, and `owner` membership inside a PostgreSQL transaction.
  - Sends a single-use verification link (`60m` expiry, SHA-256 hashed in `email_verification_tokens`). Full workspace access is blocked until verified.
- **Password Recovery (`/forgot-password` & `/reset-password`)**:
  - Rate-limited `POST /api/auth/forgot-password` returns a generic response to prevent email enumeration.
  - Generates a single-use random token (`20m` expiry, SHA-256 hashed in `password_reset_tokens`).
  - Completing `POST /api/auth/reset-password` updates the Argon2id hash and revokes **all** existing user sessions.

---

## 6. Global Super-Admin Bootstrap

Public registration never grants global super-admin privileges. To bootstrap or promote the first global super-admin securely:

1. **Protected CLI command (recommended)**:
   ```bash
   npm run admin:bootstrap -- --email admin@yourdomain.com --name "Platform Admin" --password "YourStrongPassword123!"
   ```
   (Or run `npm run admin:bootstrap` interactively without passing `--password` on the command line.)
2. **Environment configuration (first-boot only when `auth_users` is empty)**:
   Set `ADMIN_EMAIL`, `ADMIN_USERNAME`, and `ADMIN_PASSWORD` in `.env` for the first startup, then remove `ADMIN_PASSWORD` from `.env` afterward.

---

## 7. Production Deployment & Security Checklist

1. Set `NODE_ENV=production` and terminate TLS (HTTPS) at your reverse proxy or load balancer.
2. Set `COOKIE_SECURE=true` and `CLIENT_APP_URL=https://your-domain.com`.
3. Set strong unique 64-char hex secrets for `SOCIALMANAGER_MASTER_KEY`, `AUTH_JWT_SECRET`, and `OAUTH_STATE_SECRET`.
4. Restrict `ALLOWED_ORIGINS` strictly to your production domain(s).
5. Configure production `SMTP_*` credentials and test registration verification + forgot-password email delivery.
6. Run `npm run db:migrate` before rolling new app/worker instances.
7. Run the automated test suite (`npm test`, `npm --prefix client test`) and production build (`npm run build`) before deploying.
