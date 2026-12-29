const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { exec } = require('child_process');
const sherpa = require('sherpa-onnx-node');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const MODEL_DIR = './sherpa-onnx-streaming-zipformer-en-20M-2023-02-17';

// Initialize offline speech recognizer natively in Node.js
const recognizer = new sherpa.OnlineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    transducer: {
      encoder: `${MODEL_DIR}/encoder-epoch-99-avg-1.int8.onnx`,
      decoder: `${MODEL_DIR}/decoder-epoch-99-avg-1.onnx`,
      joiner: `${MODEL_DIR}/joiner-epoch-99-avg-1.int8.onnx`,
    },
    tokens: `${MODEL_DIR}/tokens.txt`,
    numThreads: 2,
  },
});

const ACTIONS = {
  play: 'playerctl play',
  pause: 'playerctl pause',
  stop: 'playerctl pause',
  next: 'playerctl next',
  previous: 'playerctl previous',
  'fast forward': 'playerctl position 15+',
  rewind: 'playerctl position 15-',
};

wss.on('connection', (ws) => {
  console.log('Phone mic connected');
  const stream = recognizer.createStream();

  ws.on('message', (chunk) => {
    // Convert incoming Int16 PCM buffer from phone into Float32 samples
    const int16 = new Int16Array(chunk.buffer, chunk.byteOffset, chunk.byteLength / 2);
    const float32 = new Float32Array(int16.length);
    for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768.0;

    stream.acceptWaveform({ sampleRate: 16000, samples: float32 });

    while (recognizer.isReady(stream)) {
      recognizer.decode(stream);
    }

    if (recognizer.isEndpoint(stream)) {
      const phrase = recognizer.getResult(stream).text.toLowerCase().trim();
      recognizer.reset(stream);

      if (!phrase) return;
      console.log('Heard:', phrase);

      for (const [key, cmd] of Object.entries(ACTIONS)) {
        if (phrase.includes(key)) {
          exec(cmd);
          ws.send(JSON.stringify({ heard: phrase, action: key }));
          break;
        }
      }
    }
  });

  ws.on('close', () => console.log('Phone disconnected'));
});

server.listen(3001, '0.0.0.0', () => console.log('Pure Node.js voice server on port 3001'));

