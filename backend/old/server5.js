const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { exec } = require('child_process');
const sherpa = require('sherpa-onnx-node');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const MODEL_DIR = './sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01';

// Map single-word @Display Names from keywords.txt to playerctl commands
const ACTIONS = {
  'PLAY': { cmd: 'playerctl play', label: 'play' },
  'PAUSE': { cmd: 'playerctl pause', label: 'pause' },
  'STOP': { cmd: 'playerctl pause', label: 'stop' },
  'NEXT': { cmd: 'playerctl next', label: 'next' },
  'PREVIOUS': { cmd: 'playerctl previous', label: 'previous' },
  'FAST FORWARD': { cmd: 'playerctl position 15+', label: 'fast forward' },
  'REWIND': { cmd: 'playerctl position 15-', label: 'rewind' },
};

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
  keywordsScore: 1.5,
  keywordsThreshold: 0.25, // Raise to 0.35 if background noise triggers single words; lower to 0.15 if it misses
});

wss.on('connection', (ws) => {
  console.log('\n[CONNECTED] Client mic connected');
  const stream = kws.createStream();
  let lastTriggerTime = 0;

  ws.on('message', (message, isBinary) => {
    if (!isBinary) return;

    const int16 = new Int16Array(message.buffer, message.byteOffset, message.byteLength / 2);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768.0;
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
          console.log(`[KEYWORD SPOTTED] "${keyword}" -> Running: ${cmd}`);
          exec(cmd, (err) => {
            if (err) console.error(`[PLAYERCTL ERROR] ${err.message}`);
          });
          ws.send(JSON.stringify({ heard: keyword, action: label }));
        }
      }
    }
  });

  ws.on('close', () => {
    console.log('\n[DISCONNECTED] Client mic disconnected');
  });
});

server.listen(3001, '0.0.0.0', () => {
  console.log('KeywordSpotter voice server ready on port 3001');
});
