const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { exec } = require('child_process');
const sherpa = require('sherpa-onnx-node');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const MODEL_DIR = './sherpa-onnx-streaming-zipformer-en-20M-2023-02-17';

// Add at the top of server.js:
const fs = require('fs');
const debugAudio = fs.createWriteStream('debug.pcm');

// Map exact commands AND common phonetic mishearings to playerctl
const ACTIONS = [
  { words: ['play', 'pay', 'clay', 'place'], cmd: 'playerctl play', label: 'play' },
  { words: ['pause', 'paws', 'cause', 'boss', 'stop', 'top'], cmd: 'playerctl pause', label: 'pause' },
  { words: ['next', 'text', 'necks'], cmd: 'playerctl next', label: 'next' },
  { words: ['previous', 'back'], cmd: 'playerctl previous', label: 'previous' },
  { words: ['fast forward', 'forward', 'skip'], cmd: 'playerctl position 15+', label: 'fast forward' },
  { words: ['rewind', 'wind', 'go back'], cmd: 'playerctl position 15-', label: 'rewind' },
];

function createRecognizer(sampleRate) {
  return new sherpa.OnlineRecognizer({
    featConfig: { sampleRate, featureDim: 80 },
    modelConfig: {
      transducer: {
        encoder: `${MODEL_DIR}/encoder-epoch-99-avg-1.int8.onnx`,
        decoder: `${MODEL_DIR}/decoder-epoch-99-avg-1.onnx`,
        joiner: `${MODEL_DIR}/joiner-epoch-99-avg-1.int8.onnx`,
      },
      tokens: `${MODEL_DIR}/tokens.txt`,
      numThreads: 2,
    },
    decodingMethod: 'modified_beam_search',
    maxActivePaths: 4,
    // Boost recognition probability for your specific music commands
    hotwordsFile: '',
    hotwordsScore: 2.5,
    enableEndpoint: 1,
    rule1MinTrailingSilence: 1.0,
    rule2MinTrailingSilence: 0.5,
    rule3MinUtteranceLength: 8,
  });
}

wss.on('connection', (ws) => {
  console.log('\n[CONNECTED] Client mic connected');
  let recognizer = null;
  let stream = null;
  let clientSampleRate = 16000;
  let lastTriggerTime = 0;

  ws.on('message', (message, isBinary) => {
    if (debugAudio.writable) debugAudio.write(message);
    if (!isBinary) {
      const config = JSON.parse(message.toString());
      if (config.sampleRate) {
        clientSampleRate = config.sampleRate;
        console.log(`[CONFIG] Initializing recognizer at ${clientSampleRate} Hz`);
        recognizer = createRecognizer(clientSampleRate);
        // Pass boosted hotwords directly to this stream
        stream = recognizer.createStream(
          'PLAY :2.5\nPAUSE :2.5\nSTOP :2.5\nNEXT :2.5\nPREVIOUS :2.5\nFAST FORWARD :3.0\nREWIND :2.5\nSKIP :2.5'
        );
      }
      return;
    }

    if (!recognizer || !stream) return;

    const int16 = new Int16Array(message.buffer, message.byteOffset, message.byteLength / 2);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) {
      float32[i] = int16[i] / 32768.0;
    }

    stream.acceptWaveform({ sampleRate: clientSampleRate, samples: float32 });

    while (recognizer.isReady(stream)) {
      recognizer.decode(stream);
    }

    const currentText = recognizer.getResult(stream).text.toLowerCase().trim();
    if (currentText) {
      process.stdout.write(`\r[HEARING] "${currentText}"                    `);

      const now = Date.now();
      if (now - lastTriggerTime > 1500) {
        for (const entry of ACTIONS) {
          if (entry.words.some((w) => currentText.includes(w))) {
            lastTriggerTime = now;
            console.log(`\n[MATCHED] "${currentText}" -> Running: ${entry.cmd}`);
            exec(entry.cmd, (err) => {
              if (err) console.error(`[PLAYERCTL ERROR] ${err.message}`);
            });
            ws.send(JSON.stringify({ heard: currentText, action: entry.label }));
            recognizer.reset(stream);
            return;
          }
        }
      }
    }

    if (recognizer.isEndpoint(stream)) {
      recognizer.reset(stream);
    }
  });

  ws.on('close', () => {
    console.log('\n[DISCONNECTED] Client mic disconnected');
  });
});

server.listen(3001, '0.0.0.0', () => {
  console.log('Voice server ready on port 3001');
});
