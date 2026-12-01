#!/usr/bin/env node

/**
 * Zoom Recording Downloader
 * Supports downloading public and shared Zoom cloud recordings directly.
 * Zero external dependencies (uses native Node.js fetch, stream, and http).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const readline = require('readline');

// Helper to fetch with retry for network resilience
async function fetchWithRetry(url, options = {}, retries = 3, delay = 1000) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fetch(url, options);
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise(res => setTimeout(res, delay * attempt));
    }
  }
}

// Helper to format bytes into readable string (e.g. 253.5 MB)
function formatBytes(bytes, decimals = 2) {
  if (!bytes || bytes === 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

// Helper to format duration in seconds to hh:mm:ss
function formatDuration(seconds) {
  if (!seconds) return '00:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m}:${s.toString().padStart(2, '0')}`;
}

// Sanitize filename for filesystem
function sanitizeFilename(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
}

// Helper to manage cookies across redirects and API calls
function createCookieJar() {
  const cookieMap = {};
  return {
    merge(res) {
      const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      for (const c of list) {
        const [pair] = c.split(';');
        const idx = pair.indexOf('=');
        if (idx !== -1) {
          cookieMap[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
        }
      }
    },
    header() {
      return Object.entries(cookieMap).map(([k, v]) => `${k}=${v}`).join('; ');
    }
  };
}

// Helper to parse window.__data__ fields from classic Zoom recording-player pages
function parseClassicPlayerData(html) {
  const dataBlockMatch = html.match(/window\.__data__\s*=\s*\{([\s\S]*?)\};/);
  if (!dataBlockMatch) return null;
  const block = dataBlockMatch[1];
  const strField = (name) => {
    const m = block.match(new RegExp(`${name}:\\s*['"]([^'"]*)['"]`));
    return m ? m[1] : '';
  };
  const boolField = (name) => {
    const m = block.match(new RegExp(`${name}:\\s*(true|false)`));
    return m ? m[1] === 'true' : false;
  };
  return {
    meetingId: strField('meetingId'),
    fileId: strField('fileId'),
    isFromShare: boolField('isFromShare'),
    accessLevel: strField('accessLevel'),
    nwsDomain: strField('nwsDomain'),
    hybridRecordingPlay: boolField('hybridRecordingPlay'),
    nodeNmsPresig: strField('nodeNmsPresig')
  };
}

// Check whether an HTML page or API error specifically indicates a passcode gate
function isPasscodeRequiredHtml(html) {
  return /id=["']?passcode["']?|name=["']?passcode["']?|Enter the passcode/i.test(html);
}

/**
 * Fetches recording media details from the newer fe-unified-player (__zm_unified_player__)
 */
async function fetchUnifiedPlayerMedia(pageHtml, urlObj, finalPageUrl, password, cookieJar, userAgent) {
  const playInfoMatch = pageHtml.match(/playInfoApi:\s*"([^"]+)"/);
  const apiDomainMatch = pageHtml.match(/apiDomain:\s*"([^"]+)"/);

  const apiDomain = apiDomainMatch ? apiDomainMatch[1] : (urlObj.origin || 'https://us02web.zoom.us');
  let playInfoApi = playInfoMatch[1].replace(/\\\//g, '/');

  if (password && !playInfoApi.includes('pwd=')) {
    const sep = playInfoApi.includes('?') ? '&' : '?';
    playInfoApi += `${sep}pwd=${encodeURIComponent(password)}`;
  }

  const playInfoRes = await fetchWithRetry(apiDomain + playInfoApi, {
    headers: {
      'User-Agent': userAgent,
      'Referer': finalPageUrl,
      'Cookie': cookieJar.header(),
      'Accept': 'application/json, text/plain, */*'
    }
  });
  cookieJar.merge(playInfoRes);

  if (!playInfoRes.ok) {
    throw new Error(`Failed to fetch play info: HTTP ${playInfoRes.status} ${playInfoRes.statusText}`);
  }

  const playInfoData = await playInfoRes.json();
  if (!playInfoData.status && playInfoData.errorMessage) {
    throw new Error(`Zoom API error: ${playInfoData.errorMessage}`);
  }

  const mediaInfo = playInfoData.result?.mediaInfo;
  if (!mediaInfo) {
    throw new Error('No media information found in Zoom response.');
  }

  const playUrl = mediaInfo.playUrl || mediaInfo.multipleSourceInfo?.speakerWithShare?.playUrl;
  if (!playUrl) {
    throw new Error('No downloadable video stream URL found for this recording.');
  }

  return {
    topic: mediaInfo.mediaTopic || 'Zoom Recording',
    owner: mediaInfo.ownerName || 'Unknown Host',
    durationSeconds: mediaInfo.mediaDuration || 0,
    createdTimeStr: mediaInfo.createdTimeStr || '',
    playUrl,
    referer: finalPageUrl,
    thumbnailUrl: mediaInfo.playThumbnail?.thumbnailUrls?.[0] || null
  };
}

/**
 * Fetches recording media details from the classic recording-player (window.__data__)
 * Used by learn.zoom.us, /rec/play/... links, and enterprise/education Zoom domains.
 */
async function fetchClassicPlayerMedia(pageHtml, shareUrl, currentUrl, password, cookieJar, userAgent) {
  let pageData = parseClassicPlayerData(pageHtml);
  let activeUrl = currentUrl;

  const fetchPlayerJson = async (apiPath, refererUrl, apiOrigin) => {
    const res = await fetchWithRetry(apiOrigin + apiPath, {
      headers: {
        'User-Agent': userAgent,
        'Referer': refererUrl,
        'Cookie': cookieJar.header(),
        'Accept': 'application/json, text/plain, */*'
      }
    });
    cookieJar.merge(res);
    if (!res.ok) {
      throw new Error(`Failed to fetch recording info: HTTP ${res.status} ${res.statusText}`);
    }
    const json = await res.json();
    if (json.errorCode && json.errorCode !== 0) {
      if (json.errorCode === 3300 || /passcode|password/i.test(json.errorMessage || '')) {
        throw new Error('This recording is password protected. Please provide the passcode with --password <passcode>');
      }
      throw new Error(`Zoom API error (${json.errorCode}): ${json.errorMessage || 'Unknown error'}`);
    }
    return json.result;
  };

  let result = null;
  let u = new URL(activeUrl);
  let guestPrefix = pageData.nwsDomain ? '/guest' : '';
  let apiOrigin = pageData.nwsDomain || u.origin;

  if (pageData.isFromShare && pageData.meetingId) {
    const query = new URLSearchParams(u.search);
    query.set('originDomain', u.host);
    if (pageData.accessLevel) query.set('accessLevel', pageData.accessLevel);
    if (password) query.set('pwd', password);

    const shareInfoPath = `/nws/recording/1.0${guestPrefix}/play/share-info/${encodeURIComponent(pageData.meetingId)}?${query.toString()}`;
    const shareResult = await fetchPlayerJson(shareInfoPath, activeUrl, apiOrigin);

    if (shareResult?.needRedirect && shareResult.redirectUrl) {
      const nextUrl = new URL(shareResult.redirectUrl, u.origin);
      if (shareResult.accessLevel) nextUrl.searchParams.set('accessLevel', shareResult.accessLevel);
      if (shareResult.canPlayFromShare !== undefined) nextUrl.searchParams.set('canPlayFromShare', String(shareResult.canPlayFromShare));
      if (shareResult.from) nextUrl.searchParams.set('from', shareResult.from);
      if (shareResult.continueMode !== undefined) nextUrl.searchParams.set('continueMode', String(shareResult.continueMode));
      if (shareResult.oldStyle !== undefined) nextUrl.searchParams.set('oldStyle', String(shareResult.oldStyle));
      if (shareResult.componentName) nextUrl.searchParams.set('componentName', shareResult.componentName);
      nextUrl.searchParams.set('originRequestUrl', shareUrl);

      const nextRes = await fetchWithRetry(nextUrl.toString(), {
        headers: {
          'User-Agent': userAgent,
          'Referer': activeUrl,
          'Cookie': cookieJar.header(),
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        redirect: 'follow'
      });
      cookieJar.merge(nextRes);
      if (!nextRes.ok) {
        throw new Error(`Failed to load redirected Zoom player page: HTTP ${nextRes.status} ${nextRes.statusText}`);
      }
      activeUrl = nextRes.url;
      u = new URL(activeUrl);
      const nextHtml = await nextRes.text();
      pageData = parseClassicPlayerData(nextHtml);
      if (!pageData) {
        throw new Error('Could not parse Zoom player configuration after redirect.');
      }
      guestPrefix = pageData.nwsDomain ? '/guest' : '';
      apiOrigin = pageData.nwsDomain || u.origin;
    } else {
      result = shareResult;
    }
  }

  if (!result && pageData.fileId) {
    const query = new URLSearchParams(u.search);
    query.set('originDomain', u.host);
    if (pageData.hybridRecordingPlay && pageData.nodeNmsPresig) {
      query.set('nodeNmsPresig', pageData.nodeNmsPresig);
    }
    if (pageData.accessLevel) query.set('accessLevel', pageData.accessLevel);
    if (password) query.set('pwd', password);

    const playInfoPath = `/nws/recording/1.0${guestPrefix}/play/info/${encodeURIComponent(pageData.fileId)}?${query.toString()}`;
    result = await fetchPlayerJson(playInfoPath, activeUrl, apiOrigin);
  }

  if (!result) {
    throw new Error('No media information found in Zoom classic player response.');
  }

  const playUrl = result.viewMp4Url || result.mp4Url || result.viewMp4WithshareUrl;
  if (!playUrl) {
    throw new Error('No downloadable video stream URL found for this recording.');
  }

  return {
    topic: result.meet?.topic || result.recording?.displayFileName || 'Zoom Recording',
    owner: result.meet?.hostName || u.hostname,
    durationSeconds: result.duration || 0,
    createdTimeStr: result.meet?.meetingStartTimeStr || '',
    playUrl,
    referer: activeUrl,
    thumbnailUrl: result.viewMp4UrlThumbnail?.thumbnail_urls?.[0] || null
  };
}

/**
 * Fetches recording information from a Zoom share or play link
 */
async function fetchRecordingInfo(shareUrl, password = '') {
  let urlObj;
  try {
    urlObj = new URL(shareUrl);
  } catch (err) {
    throw new Error(`Invalid URL: ${shareUrl}`);
  }

  const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
  const cookieJar = createCookieJar();

  // 1. Fetch initial page
  const initialRes = await fetchWithRetry(shareUrl, {
    headers: {
      'User-Agent': userAgent,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
    },
    redirect: 'follow'
  });

  if (!initialRes.ok) {
    throw new Error(`Failed to load Zoom share page: HTTP ${initialRes.status} ${initialRes.statusText}`);
  }

  cookieJar.merge(initialRes);
  const finalPageUrl = initialRes.url;
  const pageHtml = await initialRes.text();

  // 2. Detect player type: newer fe-unified-player vs classic recording-player
  let media;
  if (/playInfoApi:\s*"([^"]+)"/.test(pageHtml)) {
    media = await fetchUnifiedPlayerMedia(pageHtml, urlObj, finalPageUrl, password, cookieJar, userAgent);
  } else if (parseClassicPlayerData(pageHtml)) {
    media = await fetchClassicPlayerMedia(pageHtml, shareUrl, finalPageUrl, password, cookieJar, userAgent);
  } else if (isPasscodeRequiredHtml(pageHtml)) {
    throw new Error('This recording is password protected. Please provide the passcode with --password <passcode>');
  } else {
    throw new Error('Could not find Zoom video player configuration on the page. The link might be expired, require login, or be invalid.');
  }

  // 3. Check file size and accept-ranges
  let totalBytes = 0;
  let supportsRanges = false;
  try {
    const headRes = await fetchWithRetry(media.playUrl, {
      method: 'GET',
      headers: {
        'User-Agent': userAgent,
        'Referer': media.referer,
        'Cookie': cookieJar.header(),
        'Range': 'bytes=0-0'
      }
    });

    if (headRes.status === 206 || headRes.status === 200) {
      const cr = headRes.headers.get('content-range');
      if (cr) {
        const m = cr.match(/\/(\d+)/);
        if (m) totalBytes = parseInt(m[1], 10);
      } else {
        totalBytes = parseInt(headRes.headers.get('content-length') || '0', 10);
      }
      supportsRanges = headRes.headers.get('accept-ranges') === 'bytes' || !!cr;
    }
  } catch (err) {
    // Ignore head check error
  }

  const defaultFilename = sanitizeFilename(`${media.topic}.mp4`);

  return {
    topic: media.topic,
    owner: media.owner,
    durationSeconds: media.durationSeconds,
    durationFormatted: formatDuration(media.durationSeconds),
    createdTimeStr: media.createdTimeStr,
    playUrl: media.playUrl,
    cookies: cookieJar.header(),
    referer: media.referer,
    userAgent,
    totalBytes,
    totalFormatted: formatBytes(totalBytes),
    defaultFilename,
    supportsRanges,
    thumbnailUrl: media.thumbnailUrl
  };
}

/**
 * Downloads the video with resume support and progress callback
 */
async function downloadRecording(info, outputPath, onProgress) {
  const fileDir = path.dirname(outputPath);
  if (!fs.existsSync(fileDir)) {
    fs.mkdirSync(fileDir, { recursive: true });
  }

  let startByte = 0;
  if (fs.existsSync(outputPath)) {
    const stat = fs.statSync(outputPath);
    if (info.totalBytes > 0 && stat.size >= info.totalBytes) {
      if (onProgress) {
        onProgress({
          transferred: info.totalBytes,
          total: info.totalBytes,
          percent: 100,
          speed: 0,
          done: true
        });
      }
      return { skipped: true, path: outputPath, size: stat.size };
    }
    if (info.supportsRanges) {
      startByte = stat.size;
    } else {
      fs.unlinkSync(outputPath);
    }
  }

  const headers = {
    'User-Agent': info.userAgent,
    'Referer': info.referer,
    'Cookie': info.cookies
  };

  if (startByte > 0) {
    headers['Range'] = `bytes=${startByte}-`;
  }

  const res = await fetchWithRetry(info.playUrl, { headers });
  if (!res.ok && res.status !== 206) {
    throw new Error(`Video stream request failed: HTTP ${res.status} ${res.statusText}`);
  }

  const total = info.totalBytes || parseInt(res.headers.get('content-length') || '0', 10) + startByte;
  let transferred = startByte;
  let startTime = Date.now();
  let lastTime = startTime;
  let lastTransferred = transferred;
  let speed = 0;

  const fileStream = fs.createWriteStream(outputPath, { flags: startByte > 0 ? 'a' : 'w' });

  return new Promise(async (resolve, reject) => {
    fileStream.on('error', reject);

    const reader = res.body.getReader();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        fileStream.write(Buffer.from(value));
        transferred += value.length;

        const now = Date.now();
        if (now - lastTime >= 500) {
          const deltaSec = (now - lastTime) / 1000;
          speed = (transferred - lastTransferred) / deltaSec;
          lastTime = now;
          lastTransferred = transferred;

          if (onProgress) {
            const percent = total > 0 ? Math.min(100, (transferred / total) * 100) : 0;
            const eta = speed > 0 && total > 0 ? Math.round((total - transferred) / speed) : 0;
            onProgress({
              transferred,
              total,
              percent,
              speed,
              eta,
              done: false
            });
          }
        }
      }

      fileStream.end(() => {
        if (onProgress) {
          onProgress({
            transferred,
            total,
            percent: 100,
            speed: 0,
            eta: 0,
            done: true
          });
        }
        resolve({ skipped: false, path: outputPath, size: transferred });
      });
    } catch (err) {
      fileStream.close();
      reject(err);
    }
  });
}

/**
 * Embedded Web UI Server
 */
function startServer(port = 3000) {
  const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Zoom Recording Downloader</title>
  <style>
    :root {
      --bg: #0f172a;
      --card-bg: #1e293b;
      --card-border: #334155;
      --accent: #2563eb;
      --accent-hover: #1d4ed8;
      --text-main: #f8fafc;
      --text-muted: #94a3b8;
      --success: #10b981;
      --error: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
    body { background-color: var(--bg); color: var(--text-main); display: flex; justify-content: center; align-items: center; min-height: 100vh; padding: 20px; }
    .container { width: 100%; max-width: 680px; background: var(--card-bg); border: 1px solid var(--card-border); border-radius: 16px; padding: 32px; box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
    .header { text-align: center; margin-bottom: 24px; }
    .header h1 { font-size: 26px; font-weight: 700; display: flex; align-items: center; justify-content: center; gap: 10px; }
    .header p { color: var(--text-muted); font-size: 14px; margin-top: 6px; }
    .input-group { margin-bottom: 16px; }
    label { display: block; font-size: 13px; font-weight: 600; color: var(--text-muted); margin-bottom: 6px; }
    input[type="text"], input[type="password"] {
      width: 100%; padding: 12px 14px; background: #0f172a; border: 1px solid var(--card-border); border-radius: 8px; color: #fff; font-size: 14px; outline: none; transition: border-color 0.2s;
    }
    input[type="text"]:focus, input[type="password"]:focus { border-color: var(--accent); }
    .btn {
      width: 100%; padding: 12px; background: var(--accent); color: white; border: none; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer; transition: background 0.2s, opacity 0.2s;
    }
    .btn:hover { background: var(--accent-hover); }
    .btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .btn-secondary { background: #334155; margin-top: 10px; }
    .btn-secondary:hover { background: #475569; }
    .btn-row { display: flex; gap: 10px; margin-top: 16px; }
    .btn-row .btn { flex: 1; }
    .card { background: #0f172a; border: 1px solid var(--card-border); border-radius: 12px; padding: 20px; margin-top: 24px; display: none; }
    .card-title { font-size: 18px; font-weight: 700; margin-bottom: 12px; line-height: 1.4; color: #60a5fa; }
    .info-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; font-size: 14px; margin-bottom: 16px; }
    .info-item span:first-child { color: var(--text-muted); display: block; font-size: 12px; }
    .info-item span:last-child { font-weight: 600; }
    .progress-box { margin-top: 20px; display: none; }
    .progress-bar-bg { width: 100%; height: 10px; background: #334155; border-radius: 5px; overflow: hidden; margin-bottom: 8px; }
    .progress-bar-fill { height: 100%; width: 0%; background: var(--accent); transition: width 0.3s; }
    .progress-stats { display: flex; justify-content: space-between; font-size: 13px; color: var(--text-muted); }
    .error-msg { background: rgba(239, 68, 68, 0.15); border: 1px solid var(--error); color: #fca5a5; padding: 12px; border-radius: 8px; font-size: 14px; margin-top: 16px; display: none; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 700; background: #22c55e; color: #000; vertical-align: middle; margin-left: 6px; }
    .thumb { width: 100%; max-height: 200px; object-fit: cover; border-radius: 8px; margin-bottom: 14px; border: 1px solid var(--card-border); }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>📹 Zoom Recording Downloader</h1>
      <p>Download full-resolution Zoom cloud recordings without restrictions</p>
    </div>

    <div class="input-group">
      <label for="url">Zoom Recording Share URL</label>
      <input type="text" id="url" placeholder="https://zoom.us/rec/share/..." />
    </div>

    <div class="input-group">
      <label for="password">Passcode (if protected)</label>
      <input type="password" id="password" placeholder="Leave blank if not protected" />
    </div>

    <button id="fetchBtn" class="btn">Inspect & Fetch Video Info</button>

    <div id="errorBox" class="error-msg"></div>

    <div id="resultCard" class="card">
      <img id="thumbImg" class="thumb" style="display:none;" />
      <div id="recTopic" class="card-title"></div>
      <div class="info-grid">
        <div class="info-item">
          <span>Host / Organizer</span>
          <span id="recOwner">-</span>
        </div>
        <div class="info-item">
          <span>Duration</span>
          <span id="recDuration">-</span>
        </div>
        <div class="info-item">
          <span>Date & Time</span>
          <span id="recDate">-</span>
        </div>
        <div class="info-item">
          <span>File Size</span>
          <span id="recSize">-</span>
        </div>
      </div>

      <div class="btn-row">
        <button id="browserDownloadBtn" class="btn">Direct Browser Download</button>
        <button id="serverDownloadBtn" class="btn btn-secondary">Save to Disk (Local)</button>
      </div>

      <div id="progressBox" class="progress-box">
        <div class="progress-bar-bg">
          <div id="progressBar" class="progress-bar-fill"></div>
        </div>
        <div class="progress-stats">
          <span id="progressPercent">0%</span>
          <span id="progressSpeed">0 MB/s</span>
          <span id="progressTransferred">0 / 0 MB</span>
        </div>
        <div id="saveSuccess" style="color: #4ade80; font-size: 13px; margin-top: 8px; display: none;"></div>
      </div>
    </div>
  </div>

  <script>
    const fetchBtn = document.getElementById('fetchBtn');
    const urlInput = document.getElementById('url');
    const pwdInput = document.getElementById('password');
    const resultCard = document.getElementById('resultCard');
    const errorBox = document.getElementById('errorBox');
    const recTopic = document.getElementById('recTopic');
    const recOwner = document.getElementById('recOwner');
    const recDuration = document.getElementById('recDuration');
    const recDate = document.getElementById('recDate');
    const recSize = document.getElementById('recSize');
    const thumbImg = document.getElementById('thumbImg');
    const browserDownloadBtn = document.getElementById('browserDownloadBtn');
    const serverDownloadBtn = document.getElementById('serverDownloadBtn');
    const progressBox = document.getElementById('progressBox');
    const progressBar = document.getElementById('progressBar');
    const progressPercent = document.getElementById('progressPercent');
    const progressSpeed = document.getElementById('progressSpeed');
    const progressTransferred = document.getElementById('progressTransferred');
    const saveSuccess = document.getElementById('saveSuccess');

    let currentInfo = null;

    function showError(msg) {
      errorBox.textContent = msg;
      errorBox.style.display = 'block';
    }

    function clearError() {
      errorBox.style.display = 'none';
      errorBox.textContent = '';
    }

    fetchBtn.addEventListener('click', async () => {
      const url = urlInput.value.trim();
      const pwd = pwdInput.value.trim();
      if (!url) {
        showError('Please enter a Zoom share URL.');
        return;
      }
      clearError();
      fetchBtn.disabled = true;
      fetchBtn.textContent = 'Fetching video info...';
      resultCard.style.display = 'none';

      try {
        const res = await fetch('/api/info', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url, password: pwd })
        });
        const data = await res.json();
        if (!res.ok || data.error) {
          throw new Error(data.error || 'Failed to fetch recording info');
        }

        currentInfo = data;
        recTopic.textContent = data.topic;
        recOwner.textContent = data.owner;
        recDuration.textContent = data.durationFormatted;
        recDate.textContent = data.createdTimeStr || 'N/A';
        recSize.textContent = data.totalFormatted;

        if (data.thumbnailUrl) {
          thumbImg.src = data.thumbnailUrl;
          thumbImg.style.display = 'block';
        } else {
          thumbImg.style.display = 'none';
        }

        resultCard.style.display = 'block';
      } catch (err) {
        showError(err.message);
      } finally {
        fetchBtn.disabled = false;
        fetchBtn.textContent = 'Inspect & Fetch Video Info';
      }
    });

    browserDownloadBtn.addEventListener('click', () => {
      if (!currentInfo) return;
      const downloadUrl = '/api/stream?url=' + encodeURIComponent(urlInput.value.trim()) + '&password=' + encodeURIComponent(pwdInput.value.trim());
      window.location.href = downloadUrl;
    });

    serverDownloadBtn.addEventListener('click', async () => {
      if (!currentInfo) return;
      serverDownloadBtn.disabled = true;
      progressBox.style.display = 'block';
      saveSuccess.style.display = 'none';

      const evtSource = new EventSource('/api/download-progress?url=' + encodeURIComponent(urlInput.value.trim()) + '&password=' + encodeURIComponent(pwdInput.value.trim()));

      evtSource.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.error) {
          showError(msg.error);
          evtSource.close();
          serverDownloadBtn.disabled = false;
          return;
        }

        const pct = Math.round(msg.percent || 0);
        progressBar.style.width = pct + '%';
        progressPercent.textContent = pct + '%';
        progressSpeed.textContent = (msg.speedFormatted || '0 MB/s');
        progressTransferred.textContent = (msg.transferredFormatted || '0') + ' / ' + (msg.totalFormatted || '0');

        if (msg.done) {
          evtSource.close();
          serverDownloadBtn.disabled = false;
          saveSuccess.textContent = '🎉 Video saved to: ' + msg.outputPath;
          saveSuccess.style.display = 'block';
        }
      };

      evtSource.onerror = () => {
        evtSource.close();
        serverDownloadBtn.disabled = false;
      };
    });
  </script>
</body>
</html>`;

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && (parsedUrl.pathname === '/' || parsedUrl.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(htmlContent);
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/info') {
      let body = '';
      req.on('data', chunk => body += chunk);
      req.on('end', async () => {
        try {
          const { url, password } = JSON.parse(body || '{}');
          const info = await fetchRecordingInfo(url, password);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(info));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    // Direct browser stream / download
    if (req.method === 'GET' && parsedUrl.pathname === '/api/stream') {
      const url = parsedUrl.searchParams.get('url');
      const password = parsedUrl.searchParams.get('password') || '';
      try {
        const info = await fetchRecordingInfo(url, password);
        const headers = {
          'User-Agent': info.userAgent,
          'Referer': info.referer,
          'Cookie': info.cookies
        };

        if (req.headers.range) {
          headers['Range'] = req.headers.range;
        }

        const videoRes = await fetch(info.playUrl, { headers });
        const resHeaders = {
          'Content-Type': 'video/mp4',
          'Content-Disposition': `attachment; filename="${encodeURIComponent(info.defaultFilename)}"`,
          'Accept-Ranges': 'bytes'
        };

        if (videoRes.headers.get('content-length')) {
          resHeaders['Content-Length'] = videoRes.headers.get('content-length');
        }
        if (videoRes.headers.get('content-range')) {
          resHeaders['Content-Range'] = videoRes.headers.get('content-range');
        }

        res.writeHead(videoRes.status, resHeaders);
        const reader = videoRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
        }
        res.end();
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Error streaming video: ' + err.message);
      }
      return;
    }

    // Local server download with Server-Sent Events progress
    if (req.method === 'GET' && parsedUrl.pathname === '/api/download-progress') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive'
      });

      const url = parsedUrl.searchParams.get('url');
      const password = parsedUrl.searchParams.get('password') || '';

      try {
        const info = await fetchRecordingInfo(url, password);
        const outputPath = path.resolve(process.cwd(), info.defaultFilename);

        await downloadRecording(info, outputPath, (prog) => {
          res.write(`data: ${JSON.stringify({
            percent: prog.percent,
            speedFormatted: formatBytes(prog.speed) + '/s',
            transferredFormatted: formatBytes(prog.transferred),
            totalFormatted: formatBytes(prog.total),
            done: prog.done,
            outputPath
          })}\n\n`);
        });
      } catch (err) {
        res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
      }
      res.end();
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  server.listen(port, () => {
    console.log(`\n======================================================`);
    console.log(`🚀 Zoom Downloader Web UI running at: http://localhost:${port}`);
    console.log(`   Open http://localhost:${port} in your browser`);
    console.log(`======================================================\n`);
  });
}

/**
 * Command-Line Interface (CLI)
 */
async function main() {
  const args = process.argv.slice(2);

  if (args.includes('--ui') || args.includes('-u') || args.includes('--server')) {
    const portIdx = args.findIndex(a => a === '--port' || a === '-p');
    const port = portIdx !== -1 && args[portIdx + 1] ? parseInt(args[portIdx + 1], 10) : 3000;
    startServer(port);
    return;
  }

  let targetUrl = '';
  let outputPath = '';
  let password = '';
  let infoOnly = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      console.log(`
Zoom Recording Downloader
=========================
Usage:
  node zoom-dl.js <zoom-url> [options]
  node zoom-dl.js --ui [--port 3000]

Options:
  -o, --output <file>    Destination output file path (defaults to meeting topic.mp4)
  -p, --password <pwd>   Passcode for password-protected recordings
  -i, --info             Show recording info only (do not download)
  -u, --ui               Launch web browser interface
  -h, --help             Show this help message

Examples:
  node zoom-dl.js "https://us02web.zoom.us/rec/share/..."
  node zoom-dl.js "https://us02web.zoom.us/rec/share/..." -o my_lecture.mp4
  node zoom-dl.js --ui
      `);
      process.exit(0);
    } else if (arg === '-o' || arg === '--output') {
      outputPath = args[++i];
    } else if (arg === '-p' || arg === '--password') {
      password = args[++i];
    } else if (arg === '-i' || arg === '--info') {
      infoOnly = true;
    } else if (!arg.startsWith('-') && !targetUrl) {
      targetUrl = arg;
    }
  }

  // Interactive prompt if no URL provided
  if (!targetUrl) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });

    targetUrl = await new Promise((resolve) => {
      rl.question('Enter Zoom Recording Share URL:\n> ', (ans) => {
        rl.close();
        resolve(ans.trim());
      });
    });

    if (!targetUrl) {
      console.log('No URL provided. Exiting.');
      process.exit(0);
    }
  }

  console.log(`\n🔍 Fetching Zoom recording metadata...`);
  let info;
  try {
    info = await fetchRecordingInfo(targetUrl, password);
  } catch (err) {
    console.error(`❌ Error: ${err.message}`);
    process.exit(1);
  }

  console.log(`\n📋 Recording Details:`);
  console.log(`  Topic:       ${info.topic}`);
  console.log(`  Host:        ${info.owner}`);
  console.log(`  Duration:    ${info.durationFormatted} (${info.durationSeconds}s)`);
  console.log(`  Recorded:    ${info.createdTimeStr}`);
  console.log(`  Total Size:  ${info.totalFormatted}`);

  if (infoOnly) {
    console.log(`\nDirect Play URL:\n${info.playUrl}\n`);
    return;
  }

  const finalOutput = outputPath || path.resolve(process.cwd(), info.defaultFilename);
  console.log(`  Save Path:   ${finalOutput}`);
  console.log(`\n⏳ Starting download...`);

  let lastLineLength = 0;
  const startTime = Date.now();

  try {
    const result = await downloadRecording(info, finalOutput, (prog) => {
      const pct = prog.percent.toFixed(1).padStart(5, ' ');
      const barLen = 25;
      const filled = Math.min(barLen, Math.round((prog.percent / 100) * barLen));
      const bar = '█'.repeat(filled) + '-'.repeat(barLen - filled);
      const transferredStr = formatBytes(prog.transferred).padStart(9, ' ');
      const totalStr = formatBytes(prog.total);
      const speedStr = (formatBytes(prog.speed) + '/s').padStart(11, ' ');
      const etaStr = prog.eta ? `${prog.eta}s ETA` : '       ';

      const line = `[${bar}] ${pct}% | ${transferredStr} / ${totalStr} | ${speedStr} | ${etaStr}`;
      process.stdout.write('\r' + line);
      lastLineLength = line.length;
    });

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log('\n\n✅ Download completed successfully!');
    console.log(`  File: ${result.path}`);
    console.log(`  Size: ${formatBytes(result.size)}`);
    console.log(`  Time: ${elapsed}s`);
  } catch (err) {
    console.error(`\n\n❌ Download failed: ${err.message}`);
    process.exit(1);
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('Unexpected error:', err);
    process.exit(1);
  });
}

module.exports = {
  fetchRecordingInfo,
  downloadRecording,
  startServer
};

