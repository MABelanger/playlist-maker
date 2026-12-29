const express = require('express');
const cors = require('cors');
const https = require('https');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const sherpa = require('sherpa-onnx-node');

const RECORD_DEBUG_PCM = true;
const SESSIONS_DIR = path.join(__dirname, 'sessions');
const KEEP_M3U_PATH = path.join(SESSIONS_DIR, 'keep.m3u');
const HISTORY_M3U_PATH = path.join(SESSIONS_DIR, 'history.m3u');

// Append the current MP3 path to keep.m3u (skipping duplicates)
function saveToKeepPlaylist(trackIndex) {
  const filePath = PLAYLIST[trackIndex];
  if (!filePath) return false;

  if (!fs.existsSync(KEEP_M3U_PATH)) {
    fs.writeFileSync(KEEP_M3U_PATH, '#EXTM3U\n', 'utf8');
  }

  const existing = fs.readFileSync(KEEP_M3U_PATH, 'utf8').split(/\r?\n/);
  if (existing.includes(filePath)) {
    console.log(`[KEEP.M3U] Already saved: ${path.basename(filePath)}`);
    return true;
  }

  fs.appendFileSync(KEEP_M3U_PATH, `${filePath}\n`, 'utf8');
  console.log(`[KEEP.M3U] Saved: ${path.basename(filePath)}`);
  return true;
}

// Recursively find all .mp3 files inside a folder and its subfolders
function scanFolderRecursive(dirPath) {
  let results = [];
  if (!fs.existsSync(dirPath)) return results;

  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results = results.concat(scanFolderRecursive(fullPath));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.mp3')) {
      results.push(fullPath);
    }
  }
  return results.sort((a, b) => a.localeCompare(b));
}

// Parse an .m3u file into an ordered array of absolute MP3 file paths
function loadM3uPlaylist(m3uFilePath) {
  const m3uDir = path.dirname(m3uFilePath);
  const raw = fs.readFileSync(m3uFilePath, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((entry) => (path.isAbsolute(entry) ? entry : path.resolve(m3uDir, entry)))
    .filter((fullPath) => fs.existsSync(fullPath));
}

let PLAYLIST = [];
const cliArg = process.argv[2];

if (cliArg) {
  const targetPath = path.resolve(cliArg);
  if (!fs.existsSync(targetPath)) {
    console.error(`Error: Path not found at ${targetPath}`);
    process.exit(1);
  }

  if (fs.statSync(targetPath).isDirectory()) {
    PLAYLIST = scanFolderRecursive(targetPath);
    console.log(`Loaded ${PLAYLIST.length} MP3s recursively from folder: ${targetPath}`);
  } else {
    PLAYLIST = loadM3uPlaylist(targetPath);
    console.log(`Loaded ${PLAYLIST.length} tracks from playlist: ${targetPath}`);
  }
} else {
  const defaultMusicDir = path.join(__dirname, 'music');
  PLAYLIST = scanFolderRecursive(defaultMusicDir);
  console.log(`No argument provided — loaded ${PLAYLIST.length} MP3s recursively from ${defaultMusicDir}`);
}

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'dist')));

app.get('/songs', (req, res) => {
  const trackNames = PLAYLIST.map((fullPath) => path.basename(fullPath));
  res.json(trackNames);
});

app.get('/stream/:index', (req, res) => {
  const idx = parseInt(req.params.index, 10);
  const filePath = PLAYLIST[idx];
  if (!filePath) return res.status(404).send('Track not found');
  res.sendFile(filePath);
});

let lastLoggedIndex = null;
app.post('/history', (req, res) => {
  const idx = parseInt(req.body.index, 10);
  const filePath = PLAYLIST[idx];
  if (!filePath) return res.status(400).json({ ok: false });

  // Prevent duplicate entries when pausing and resuming the same track
  if (idx !== lastLoggedIndex) {
    if (!fs.existsSync(HISTORY_M3U_PATH)) {
      fs.writeFileSync(HISTORY_M3U_PATH, '#EXTM3U\n', 'utf8');
    }
    fs.appendFileSync(HISTORY_M3U_PATH, `${filePath}\n`, 'utf8');
    lastLoggedIndex = idx;
    console.log(`[HISTORY.M3U] Logged (${idx}): ${path.basename(filePath)}`);
  }

  res.json({ ok: true });
});

const sslOptions = {
  key: fs.readFileSync(path.join(__dirname, '/cert/key.pem')),
  cert: fs.readFileSync(path.join(__dirname, '/cert/cert.pem')),
};

const server = https.createServer(sslOptions, app);
const wss = new WebSocket.Server({ server });

const MODEL_DIR = './sherpa-onnx-whisper-base.en';

const ACTIONS = [
  { pattern: /\b(play|lately|lay|clay)\b/g, action: 'play' },
  { pattern: /\b(pause|stop|boss)\b/g, action: 'pause' },
  { pattern: /\b(next)\b/g, action: 'next' },
  { pattern: /\b(previous|back)\b/g, action: 'previous' },
  { pattern: /\b(fast forward|forward|skip)\b/g, action: 'forward' },
  { pattern: /\b(rewind)\b/g, action: 'rewind' },
  { pattern: /\b(middle|half|halfway)\b/g, action: 'middle' },
  { pattern: /\b(keep|save|favorite)\b/g, action: 'keep' },
];

const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    whisper: {
      encoder: `${MODEL_DIR}/base.en-encoder.int8.onnx`,
      decoder: `${MODEL_DIR}/base.en-decoder.int8.onnx`,
      language: 'en',
      task: 'transcribe',
    },
    tokens: `${MODEL_DIR}/base.en-tokens.txt`,
    numThreads: 2,
  },
});

const SPEECH_THRESHOLD = 0.20;
const SILENCE_LIMIT_SAMPLES = 16000 * 0.7;
const MIN_SPEECH_SAMPLES = 16000 * 0.25;
const MAX_BUFFER_SAMPLES = 16000 * 5;
const PRE_ROLL_CHUNKS = 3;

wss.on('connection', (ws) => {
  console.log('\n[CONNECTED] Phone connected over WSS');
  const pcmFile = RECORD_DEBUG_PCM ? fs.createWriteStream('debug.pcm') : null;

  let currentTrackIndex = 0; // Tracks which song is currently playing on the phone
  let preRoll = [];
  let audioChunks = [];
  let totalSamples = 0;
  let isSpeaking = false;
  let silentSamples = 0;

  ws.on('message', (message, isBinary) => {
    // Handle JSON messages from React (track index updates)
    if (!isBinary) {
      try {
        const data = JSON.parse(message.toString());
        if (typeof data.currentIndex === 'number') {
          currentTrackIndex = data.currentIndex;
        }
      } catch {}
      return;
    }

    const alignedBuffer = Buffer.from(message);
    const sampleCount = Math.floor(alignedBuffer.byteLength / 2);
    if (sampleCount === 0) return;

    if (pcmFile && pcmFile.writable) {
      pcmFile.write(alignedBuffer.subarray(0, sampleCount * 2));
    }

    const int16 = new Int16Array(alignedBuffer.buffer, alignedBuffer.byteOffset, sampleCount);
    const float32 = new Float32Array(sampleCount);

    let peak = 0;
    for (let i = 0; i < sampleCount; i++) {
      const sample = int16[i] / 32768.0;
      float32[i] = sample;
      if (Math.abs(sample) > peak) peak = Math.abs(sample);
    }

    if (peak > SPEECH_THRESHOLD) {
      if (!isSpeaking) {
        isSpeaking = true;
        process.stdout.write('\r[LISTENING] Speaking detected...          ');
        for (const oldChunk of preRoll) {
          audioChunks.push(oldChunk);
          totalSamples += oldChunk.length;
        }
        preRoll = [];
      }
      silentSamples = 0;
      audioChunks.push(float32);
      totalSamples += float32.length;
    } else if (isSpeaking) {
      audioChunks.push(float32);
      totalSamples += float32.length;
      silentSamples += float32.length;

      if (silentSamples >= SILENCE_LIMIT_SAMPLES || totalSamples >= MAX_BUFFER_SAMPLES) {
        isSpeaking = false;

        if (totalSamples >= MIN_SPEECH_SAMPLES) {
          const fullUtterance = new Float32Array(totalSamples);
          let offset = 0;
          for (const chunk of audioChunks) {
            fullUtterance.set(chunk, offset);
            offset += chunk.length;
          }

          const stream = recognizer.createStream();
          stream.acceptWaveform({ sampleRate: 16000, samples: fullUtterance });
          recognizer.decode(stream);

          const text = recognizer.getResult(stream).text
            .toLowerCase()
            .replace(/-/g, ' ')
            .replace(/[^a-z\s]/g, '')
            .trim();

          if (text) {
            console.log(`\n[WHISPER HEARD] "${text}"`);
            for (const entry of ACTIONS) {
              const matches = text.match(entry.pattern);
              if (matches && matches.length > 0) {
                const count = matches.length;
                if (entry.action === 'keep') {
                  saveToKeepPlaylist(currentTrackIndex);
                }
                console.log(`[SENDING TO PHONE] ${entry.action} (x${count})`);
                ws.send(JSON.stringify({ heard: text, action: entry.action, count }));
                break;
              }
            }
          }
        }

        audioChunks = [];
        totalSamples = 0;
        silentSamples = 0;
      }
    } else {
      preRoll.push(float32);
      if (preRoll.length > PRE_ROLL_CHUNKS) preRoll.shift();
    }
  });

  ws.on('close', () => {
    if (pcmFile) pcmFile.end();
    console.log('\n[DISCONNECTED] Phone disconnected');
  });
});

server.listen(3001, '0.0.0.0', () => {
  console.log('HTTPS + WSS Voice MP3 server ready on port 3001');
});
