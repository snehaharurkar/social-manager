# SocialManager · Free YouTube & Instagram Automation Suite

A self-hosted, personal social media automation application with post scheduling, auto-reply rules, unified inbox, and channel management. 100% free with no PRO paywalls.

---

## Windows Quick-Start (Beginner-Friendly)

### 1. Install Prerequisites
Install the required tools on Windows:
- **Git for Windows**: https://git-scm.com/download/win
- **Node.js 22.5+**: https://nodejs.org/

And choose **one** PostgreSQL database option (Docker is **optional**):
- **Option A — Docker Desktop (Easiest):** https://www.docker.com/products/docker-desktop/ (open Docker Desktop and wait until it says **Engine running**).
- **Option B — Existing PostgreSQL (No Docker required):** PostgreSQL 15+ installed on Windows (https://www.postgresql.org/download/windows/) or an accessible remote PostgreSQL server.

### 2. Clone the Repository
```bat
git clone <your-repository-url>
cd social-manager
```

### 3. Run `setup.bat`
Double-click `setup.bat` (or run `setup.bat` in Command Prompt / PowerShell).

`setup.bat` automatically detects your environment and supports both paths:
- **Path 1 — Docker PostgreSQL (port `5433`):** If Docker Desktop is running and you choose `[1] Docker PostgreSQL`, `setup.bat` creates `.env` with strong random secrets, starts the `postgres:16-alpine` container on `127.0.0.1:5433` (mapped to container port `5432`) with persistent named volume `socialmanager_pgdata`, installs dependencies, runs `npm run db:migrate`, and builds the frontend.
- **Path 2 — Existing PostgreSQL (No Docker):** If Docker is not installed/running (or you choose `[2] Existing PostgreSQL`), `setup.bat` checks for a local PostgreSQL service/installation, lets you enter your PostgreSQL host, port (e.g. `5432`), database name, username, password, and SSL setting, **validates the connection** before saving `.env`, runs `npm run db:migrate`, and builds the frontend.
- **Existing `.env` safety:** If `.env` already exists (for example, pointing to an existing PostgreSQL on port `5432`), `setup.bat` never overwrites it and validates the existing connection directly.

### 4. Run `start.bat`
Double-click `start.bat` (or run `start.bat` in Command Prompt / PowerShell).

`start.bat` will:
- Verify setup is complete and test PostgreSQL connectivity directly (Docker is **not** required when using an existing PostgreSQL server; if using Docker PostgreSQL, `start.bat` starts the container if stopped).
- Launch the Express backend (`npm start`) and background worker (`npm run worker`) in separate terminal windows so logs remain visible.
- Open **http://localhost:5000** in your default browser.

### 5. Open http://localhost:5000
On your very first visit to **http://localhost:5000**, follow the on-screen **Initialize Workspace Admin** prompt to create your own administrator username and password. Optional API keys (Gemini, OpenAI, Google/YouTube, Meta/Instagram, Telegram, etc.) can be added later in **Settings** or in `.env`.

### 6. How to Stop and Restart the App
- **Stop:** Double-click `stop.bat` (or run `stop.bat`). This gracefully stops the backend and worker processes without requiring Docker and while **preserving** your PostgreSQL database/volumes, uploaded files in `uploads/`, and `.env`.
- **Restart:** Run `start.bat` again (make sure your PostgreSQL service or Docker Desktop is running).
- **Important:** Do **not** run `docker compose down -v` or delete the `socialmanager_pgdata` volume unless you intentionally want to wipe all Docker PostgreSQL data.

---

## 🚀 How to Run in VS Code

### Method 1: One-Click Run & Debug (F5)
1. Open VS Code.
2. Click **File** > **Open Folder...** and select `D:\social-manager`.
3. Press **`F5`** (or go to the **Run & Debug** panel on the left sidebar and click **Run Social Manager**).
4. The server will launch in the integrated terminal and run at **http://localhost:5000**.

---

### Method 2: Via VS Code Integrated Terminal
1. Open the project folder in VS Code (`File` > `Open Folder` > `D:\social-manager`).
2. Open the terminal (`Ctrl + ~` or `Terminal` > `New Terminal`).
3. Run:
   ```bash
   npm start
   ```
4. Open **http://localhost:5000** in your web browser.

---

### Development Mode (Editing Frontend with Live Reload)
If you modify frontend files in `client/src`:
1. Start the server in one terminal:
   ```bash
   npm start
   ```
2. In a second terminal, start Vite live-reload:
   ```bash
   npm run dev:client
   ```
   (Vite runs on http://localhost:5173 with hot-module reloading and proxies API calls to port 5000).
3. When ready to build production frontend:
   ```bash
   npm run build
   ```

---

## 📁 Project Architecture
```
D:\social-manager
├── .vscode/               # VS Code launch & task configurations (F5 ready)
├── server/                # Backend API & Automation Engine
│   ├── index.js           # Express app & static file server (Port 5000)
│   ├── db.js              # Native SQLite database (zero-config, stored in data/social_manager.db)
│   ├── routes/            # auth, channels, rules, posts, comments, settings
│   └── services/          # youtube.js, instagram.js, ai.js (Gemini), scheduler.js
├── client/                # React 19 + TypeScript + Vite 8 + Tailwind CSS Frontend
│   ├── src/               # Light theme UI components & views
│   └── dist/              # Compiled production build served by Express
└── package.json           # Root scripts
```
