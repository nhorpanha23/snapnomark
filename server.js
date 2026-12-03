'use strict';

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

const ALLOWED_QUALITIES = new Set(['1080', '720', '480', 'mp3']);

// Optional proxy & cookies support for cloud/datacenter IPs (e.g., Render/AWS)
const YTDLP_PROXY = process.env.YTDLP_PROXY ? process.env.YTDLP_PROXY.trim() : '';

let cookiesFilePath = null;
if (process.env.YTDLP_COOKIES && process.env.YTDLP_COOKIES.trim()) {
  try {
    cookiesFilePath = path.join(os.tmpdir(), 'snapnomark-cookies.txt');
    fs.writeFileSync(cookiesFilePath, process.env.YTDLP_COOKIES.trim() + '\n', { mode: 0o600 });
  } catch (e) {
    console.error('Failed to write YTDLP_COOKIES file:', e.message);
    cookiesFilePath = null;
  }
}

// Small bounded cache remembering which YouTube player_client succeeded for a URL
const workingClientCache = new Map();
function rememberWorkingClient(url, client) {
  if (!client) return;
  if (workingClientCache.size >= 200) {
    const oldestKey = workingClientCache.keys().next().value;
    workingClientCache.delete(oldestKey);
  }
  workingClientCache.set(url, client);
}

function getBaseYtDlpArgs(playerClient = null) {
  const args = ['-4', '--no-playlist', '--no-warnings', '--remote-components', 'ejs:github'];
  if (YTDLP_PROXY) {
    args.push('--proxy', YTDLP_PROXY);
  }
  if (cookiesFilePath) {
    args.push('--cookies', cookiesFilePath);
  }
  if (playerClient) {
    args.push('--extractor-args', `youtube:player_client=${playerClient}`);
  }
  return args;
}

function isBotCheckError(rawMessage) {
  const lower = String(rawMessage || '').toLowerCase();
  return lower.includes('sign in to confirm') || lower.includes('not a bot') || lower.includes('use --cookies');
}

function formatYtDlpError(rawMessage) {
  const msg = String(rawMessage || '');
  const lower = msg.toLowerCase();
  if (lower.includes('instagram') && (lower.includes('login') || lower.includes('rate-limit') || lower.includes('cookies'))) {
    return 'Instagram requested login or rate-limited this server IP. Try a public Reel link or configure YTDLP_PROXY / YTDLP_COOKIES on the server.';
  }
  if (isBotCheckError(msg)) {
    return 'This cloud server IP was rate-limited by the platform. Try another public Instagram, Facebook, or TikTok link, or configure YTDLP_PROXY.';
  }
  if (lower.includes('private video') || lower.includes('login required') || lower.includes('sign in')) {
    return 'This video is private or requires login.';
  }
  if (lower.includes('unsupported url')) {
    return 'Unsupported URL. Please paste a public Instagram, Facebook, or TikTok video link.';
  }
  const errorLine = msg
    .split(/\r?\n/)
    .find((line) => line.includes('ERROR:')) || msg;
  const cleaned = errorLine.replace(/^.*ERROR:\s*/i, '').trim();
  return cleaned ? `Extraction failed: ${cleaned.slice(0, 160)}` : 'Unable to extract metadata for this URL. Ensure the video is public and supported.';
}

app.use(cors());
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname)));

/**
 * Validate that a raw input string is a well-formed HTTP/HTTPS URL.
 * Returns the normalized URL string or null if invalid.
 */
function validateHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Format duration in seconds into MM:SS.
 */
function formatDuration(seconds) {
  const numeric = Number(seconds);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return '00:00';
  }
  const totalSeconds = Math.floor(numeric);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Format byte count into human-readable file size string.
 */
function formatBytes(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return 'Auto';
  if (num < 1024 * 1024) {
    return `${(num / 1024).toFixed(0)} KB`;
  }
  if (num < 1024 * 1024 * 1024) {
    return `${(num / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * Detect platform from yt-dlp extractor metadata and URL hostname.
 */
function detectPlatform(urlString, extractorHint = '') {
  let host = '';
  try {
    host = new URL(urlString).hostname.toLowerCase();
  } catch {
    host = '';
  }
  const hint = String(extractorHint).toLowerCase();

  if (host.includes('instagram.com') || host.includes('instagr.am') || hint.includes('instagram')) {
    return { platform: 'instagram', platformLabel: 'Instagram' };
  }
  if (host.includes('facebook.com') || host.includes('fb.watch') || host.includes('fb.com') || hint.includes('facebook')) {
    return { platform: 'facebook', platformLabel: 'Facebook' };
  }
  if (host.includes('tiktok.com') || hint.includes('tiktok')) {
    return { platform: 'tiktok', platformLabel: 'TikTok' };
  }
  return { platform: 'web', platformLabel: 'Web Video' };
}

/**
 * Estimate bytes for a specific target height or audio stream from yt-dlp format list.
 */
function estimateFormatSize(formats, durationSeconds, targetHeight, fallbackKbps) {
  const list = Array.isArray(formats) ? formats : [];

  // Best audio stream size (for muxed video estimates or MP3)
  const audioStreams = list.filter((f) => f.vcodec === 'none' && f.acodec && f.acodec !== 'none');
  const bestAudio = audioStreams.sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0))[0];
  const audioSize = bestAudio ? (bestAudio.filesize || bestAudio.filesize_approx || 0) : 0;

  if (targetHeight === 'mp3') {
    if (audioSize > 0) return formatBytes(audioSize);
    if (durationSeconds > 0) {
      return formatBytes(((320 * 1000) / 8) * durationSeconds);
    }
    return 'Auto';
  }

  const maxH = Number(targetHeight);
  const matchingVideos = list
    .filter((f) => Number(f.height) > 0 && Number(f.height) <= maxH && f.vcodec !== 'none')
    .sort((a, b) => Number(b.height) - Number(a.height) || (b.tbr || 0) - (a.tbr || 0));

  const bestVideo = matchingVideos[0];
  if (bestVideo) {
    const videoSize = bestVideo.filesize || bestVideo.filesize_approx || 0;
    if (videoSize > 0) {
      const includesAudio = bestVideo.acodec && bestVideo.acodec !== 'none';
      return formatBytes(includesAudio ? videoSize : videoSize + audioSize);
    }
    if (bestVideo.tbr && durationSeconds > 0) {
      return formatBytes(((Number(bestVideo.tbr) * 1000) / 8) * durationSeconds);
    }
  }

  if (durationSeconds > 0) {
    return formatBytes(((fallbackKbps * 1000) / 8) * durationSeconds);
  }
  return 'Auto';
}

/**
 * Run yt-dlp metadata extraction asynchronously without shell invocation.
 */
function runYtDlpJson(url, playerClient = null) {
  return new Promise((resolve, reject) => {
    const args = ['--dump-single-json', ...getBaseYtDlpArgs(playerClient), '--', url];
    execFile('yt-dlp', args, { timeout: 30000, maxBuffer: 25 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(stderr ? stderr.trim() : err.message));
      }
      try {
        const parsed = JSON.parse(stdout);
        resolve(parsed);
      } catch {
        reject(new Error('Failed to parse metadata returned by yt-dlp.'));
      }
    });
  });
}

async function fetchYtDlpInfo(url) {
  const isYouTube = detectPlatform(url).platform === 'youtube';
  const clientsToTry = isYouTube && !cookiesFilePath
    ? [null, 'android_vr', 'mweb']
    : [null];

  let lastError = null;
  for (const client of clientsToTry) {
    try {
      const info = await runYtDlpJson(url, client);
      if (client) {
        rememberWorkingClient(url, client);
      } else {
        workingClientCache.delete(url);
      }
      return info;
    } catch (err) {
      lastError = err;
      if (!isYouTube) {
        throw err;
      }
    }
  }
  throw lastError;
}

/**
 * POST /api/info
 * Validates URL, runs yt-dlp metadata lookup, and returns normalized preview JSON.
 */
app.post('/api/info', async (req, res) => {
  const validUrl = validateHttpUrl(req.body && req.body.url);
  if (!validUrl) {
    return res.status(400).json({ error: 'Please provide a valid HTTP or HTTPS video URL.' });
  }

  try {
    const info = await fetchYtDlpInfo(validUrl);
    const { platform, platformLabel } = detectPlatform(validUrl, info.extractor_key || info.extractor);
    const durationSeconds = Number(info.duration) || 0;
    const formats = Array.isArray(info.formats) ? info.formats : [];

    const options = [
      {
        qualityKey: '1080',
        quality: '1080',
        label: '1080p Full HD',
        ext: 'MP4',
        size: estimateFormatSize(formats, durationSeconds, '1080', 2600),
        badge: 'Full HD • Free Ad',
        requiresAd: true
      },
      {
        qualityKey: '720',
        quality: '720',
        label: '720p HD',
        ext: 'MP4',
        size: estimateFormatSize(formats, durationSeconds, '720', 1300),
        badge: 'Instant',
        requiresAd: false
      },
      {
        qualityKey: '480',
        quality: '480',
        label: '480p SD',
        ext: 'MP4',
        size: estimateFormatSize(formats, durationSeconds, '480', 700),
        badge: 'Data Saver',
        requiresAd: false
      },
      {
        qualityKey: 'mp3',
        quality: 'mp3',
        label: '320kbps Audio',
        ext: 'MP3',
        size: estimateFormatSize(formats, durationSeconds, 'mp3', 320),
        badge: 'High Quality',
        requiresAd: false
      }
    ];

    return res.json({
      url: validUrl,
      platform,
      platformLabel,
      title: info.title || 'Untitled Video',
      author: info.uploader || info.channel || info.uploader_id || 'Creator',
      duration: formatDuration(durationSeconds),
      durationSeconds,
      thumbnail: info.thumbnail || '',
      formats: options
    });
  } catch (err) {
    console.error('[/api/info] Extraction error:', err.message);
    return res.status(422).json({
      error: formatYtDlpError(err.message)
    });
  }
});

/**
 * GET /api/download?url=...&quality=1080|720|480|mp3
 * Streams output directly from yt-dlp (-o -) to the HTTP response.
 */
app.get('/api/download', (req, res) => {
  const validUrl = validateHttpUrl(req.query.url);
  if (!validUrl) {
    return res.status(400).json({ error: 'Invalid or missing HTTP/HTTPS url parameter.' });
  }

  const quality = String(req.query.quality || '').toLowerCase();
  if (!ALLOWED_QUALITIES.has(quality)) {
    return res.status(400).json({ error: 'Invalid quality parameter. Allowed values: 1080, 720, 480, mp3.' });
  }

  const isAudio = quality === 'mp3';
  const ext = isAudio ? 'mp3' : 'mp4';
  const contentType = isAudio ? 'audio/mpeg' : 'video/mp4';
  const isYouTube = detectPlatform(validUrl).platform === 'youtube';

  function buildDownloadArgs(playerClient) {
    const args = getBaseYtDlpArgs(playerClient);
    if (isAudio) {
      args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
    } else {
      const formatSelector =
        `bestvideo[height<=?${quality}][vcodec^=avc1]+bestaudio[acodec^=mp4a]/` +
        `best[height<=?${quality}][vcodec!=?none][acodec!=?none][ext=mp4]/` +
        `bestvideo[height<=?${quality}][ext=mp4]+bestaudio/` +
        `bestvideo[height<=?${quality}]+bestaudio/` +
        `best[vcodec!=?none][acodec!=?none]/best[vcodec!=?none]/best`;
      args.push(
        '-f',
        formatSelector,
        '--merge-output-format',
        'mp4',
        '--ppa',
        'Merger+ffmpeg:-movflags frag_keyframe+empty_moov'
      );
    }
    args.push('-o', '-', '--', validUrl);
    return args;
  }

  let activeChild = null;
  let clientAborted = false;

  const killChildOnAbort = () => {
    clientAborted = true;
    if (!res.writableEnded && activeChild && !activeChild.killed) {
      activeChild.kill('SIGKILL');
    }
  };

  req.on('close', killChildOnAbort);
  res.on('close', killChildOnAbort);

  function startStream(playerClient, canRetryFallback) {
    if (clientAborted || res.writableEnded) return;

    const ytdlpProcess = spawn('yt-dlp', buildDownloadArgs(playerClient), { stdio: ['ignore', 'pipe', 'pipe'] });
    activeChild = ytdlpProcess;
    let headersSentForStream = false;
    let stderrOutput = '';

    ytdlpProcess.stdout.on('data', (chunk) => {
      if (clientAborted || res.writableEnded) return;
      if (!headersSentForStream) {
        headersSentForStream = true;
        res.setHeader('Content-Disposition', `attachment; filename="snapnomark-${quality}.${ext}"`);
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-store');
      }
      if (!res.write(chunk)) {
        ytdlpProcess.stdout.pause();
        res.once('drain', () => ytdlpProcess.stdout.resume());
      }
    });

    ytdlpProcess.stderr.on('data', (chunk) => {
      if (stderrOutput.length < 4096) {
        stderrOutput += chunk.toString();
      }
    });

    ytdlpProcess.on('error', (err) => {
      console.error('[/api/download] Spawn error:', err.message);
      if (!res.headersSent && !headersSentForStream) {
        res.status(500).json({ error: 'Failed to launch video extraction process.' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    ytdlpProcess.on('close', (code) => {
      if (clientAborted) return;

      if (code !== 0 && code !== null) {
        if (canRetryFallback && !headersSentForStream && !res.headersSent) {
          console.warn('[/api/download] Retrying YouTube stream with android_vr client...');
          return startStream('android_vr', false);
        }
        console.error(`[/api/download] yt-dlp exited with code ${code}: ${stderrOutput.trim()}`);
        if (!res.headersSent && !headersSentForStream) {
          return res.status(422).json({ error: formatYtDlpError(stderrOutput) });
        }
      }

      if (!res.writableEnded) {
        res.end();
      }
    });
  }

  const cachedClient = workingClientCache.get(validUrl) || null;
  const allowFallbackRetry = isYouTube && !cookiesFilePath && cachedClient !== 'android_vr';
  startStream(cachedClient, allowFallbackRetry);
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`SnapNoMark server listening on port ${PORT}`);
});
