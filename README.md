# 📹 Zoom Recording Downloader

A lightweight, zero-dependency tool to download full-resolution Zoom cloud recordings directly, even when the download button is disabled on Zoom.

---

## 🚀 Features

- **Original Quality**: Downloads the original MP4 file directly from Zoom's storage.
- **Resumable Downloads**: Automatically resumes interrupted downloads using HTTP byte ranges.
- **Dual Interface**:
  - **Terminal / CLI**: Command-line interface with real-time progress bar, transfer speed, and ETA.
  - **Modern Web UI**: Clean, dark-mode browser interface to inspect and download with one click.
- **Zero External Dependencies**: Powered purely by built-in Node.js features (`fetch`, `http`, `fs`). No `npm install` required.
- **Passcode Support**: Supports password-protected Zoom links.

---

## ⚡ Quick Start

### Option 1: One-Click Run (Windows)
- Double-click **`download.bat`** to prompt for a URL and download via terminal.
- Double-click **`run-ui.bat`** to open the browser UI at `http://localhost:3000`.

---

### Option 2: Command Line (CLI)

#### Download a Recording:
```bash
node zoom-dl.js "https://zoom.us/rec/share/..."
```

#### Custom Output File:
```bash
node zoom-dl.js "https://zoom.us/rec/share/..." -o "my_video.mp4"
```

#### Passcode Protected Recording:
```bash
node zoom-dl.js "https://zoom.us/rec/share/..." -p "yourPasscode"
```

#### Inspect Recording Details (without downloading):
```bash
node zoom-dl.js --info "https://zoom.us/rec/share/..."
```

---

### Option 3: Web UI

Launch the web app:
```bash
node zoom-dl.js --ui
```
or
```bash
npm start
```
Then visit: `http://localhost:3000`

---

## 📄 License
MIT
