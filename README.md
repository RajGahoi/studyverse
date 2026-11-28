# StudyVerse Monorepo (Extension & Backend)

StudyVerse is an all-in-one focus, productivity, and distraction replay browser extension coupled with a real-time collaborative backend.

## 📁 Repository Structure

```
├── backend/                  # StudyVerse Express + SQLite + Socket.io Server
│   ├── src/                  # Server source (Auth, Sync, Rooms, Boards, Flashcards, Tasks, FocusLab)
│   ├── test/                 # Test suite (8 integration tests)
│   ├── Dockerfile            # Container deployment configuration
│   ├── package.json
│   └── README.md
└── extension/                # StudyVerse Manifest V3 Chrome Extension
    ├── content/              # Content scripts (floating timers, companion pets)
    ├── dashboard/            # Full-featured dashboard UI (Cloud sync, Friends, Flashcards, FocusLab)
    ├── offscreen/            # Offscreen audio worker for white noise and focus sounds
    ├── popup/                # Extension popup
    ├── shared/               # Shared API client (`shared/api.js`), cloud sync, and models
    ├── utils/                # Distraction replay, habit tracking, analytics, and gamification
    ├── tests/                # Test suite for Focus Lab and core business logic
    ├── manifest.json         # Chrome MV3 manifest
    └── package.json
```

---

## 🚀 Getting Started

### 1. Setting up the Backend
```bash
cd backend
npm install
npm test
npm start
```
The server will run at `http://localhost:4000`. You can verify it with:
```bash
curl http://localhost:4000/health
```

### 2. Loading the Chrome Extension
1. Open Google Chrome (or any Chromium browser like Edge/Brave).
2. Navigate to `chrome://extensions`.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked**.
5. Select the `extension/` directory of this repository.
6. The extension is now installed! You can configure the Backend URL in the extension dashboard settings (defaults to `http://localhost:4000`).

---

## 🧪 Testing

- **Backend Tests:**
  ```bash
  cd backend
  npm test
  ```
- **Extension Tests:**
  ```bash
  cd extension
  npm test
  ```
