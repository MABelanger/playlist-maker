const express = require('express');
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');
const { exec } = require('child_process');
const sherpa = require('sherpa-onnx-node');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const MODEL_DIR = './sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01';

// Toggle to true when you want to record incoming mic audio to debug.pcm
const RECORD_DEBUG_PCM = true;

// Map the @Display Names from keywords.txt to Linux playerctl commands
const ACTIONS = {
  'PLAY': { cmd: 'playerctl play', label: 'play' },
  'PAUSE': { cmd: 'playerctl pause', label: 'pause' },
  'STOP': { cmd: 'playerctl pause', label: 'stop' },
  'NEXT': { cmd: 'playerctl next', label: 'next' },
  'PREVIOUS': { cmd: 'playerctl previous', label: 'previous' },
  'FAST FORWARD': { cmd: 'playerctl position 15+', label: 'fast forward' },
  'REWIND': { cmd: 'playerctl position 15-', label: 'rewind' },
};

// Initialize dedicated Keyword Spotter
const kws = new sherpa.KeywordSpotter({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    transducer: {
      encoder: `${MODEL_DIR}/encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx`,
      decoder: `${MODEL_DIR}/decoder-epoch-12-avg-2-chunk-16-left-64.onnx`,
      joiner: `${MODEL_DIR}/joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx`,
    },
    tokens: `${MODEL_DIR}/tokens.txt`,
    numThreads: 2,
  },
  keywordsFile: './keywords.txt',
  keywordsScore: 2.0,
  keywordsThreshold: 0.10, // Lower = easier to trigger; raise to 0.25 if background noise triggers it
});

wss.on('connection', (ws) => {
  console.log('\n[CONNECTED] Client mic connected');
  const stream = kws.createStream();
  const pcmFile = RECORD_DEBUG_PCM ? fs.createWriteStream('debug.pcm') : null;

  let lastTriggerTime = 0;
  let chunkCount = 0;

  ws.on('message', (message, isBinary) => {
    if (!isBinary) return;

    // Save raw 16kHz Int16 PCM bytes for playback/testing with `aplay` or `test_pcm.js`
    if (pcmFile && pcmFile.writable) {
      pcmFile.write(message);
    }

    const int16 = new Int16Array(message.buffer, message.byteOffset, message.byteLength / 2);
    const float32 = new Float32Array(int16.length);

    let peak = 0;
    for (let i = 0; i < int16.length; i++) {
      const sample = int16[i] / 32768.0;
      float32[i] = sample;
      if (Math.abs(sample) > peak) peak = Math.abs(sample);
    }

    // Print live volume meter every ~1 second
    if (++chunkCount % 6 === 0) {
      process.stdout.write(`\r[MIC VOLUME] ${(peak * 100).toFixed(1)}%   `);
    }

    stream.acceptWaveform({ sampleRate: 16000, samples: float32 });

    while (kws.isReady(stream)) {
      kws.decode(stream);
      const result = kws.getResult(stream);

      if (result && result.keyword) {
        const keyword = result.keyword.trim();
        kws.reset(stream);

        const now = Date.now();
        if (now - lastTriggerTime > 2000 && ACTIONS[keyword]) {
          lastTriggerTime = now;
          const { cmd, label } = ACTIONS[keyword];
          console.log(`\n[KEYWORD SPOTTED] "${keyword}" -> Running: ${cmd}`);
          exec(cmd, (err) => {
            if (err) console.error(`[PLAYERCTL ERROR] ${err.message}`);
          });
          ws.send(JSON.stringify({ heard: keyword, action: label }));
        }
      }
    }
  });

  ws.on('close', () => {
    if (pcmFile) pcmFile.end();
    console.log('\n[DISCONNECTED] Client mic disconnected (debug.pcm saved)');
  });
});

server.listen(3001, '0.0.0.0', () => {
  console.log('KeywordSpotter voice server ready on port 3001');
});
