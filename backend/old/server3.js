const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const { exec } = require('child_process');
const sherpa = require('sherpa-onnx-node');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const MODEL_DIR = './sherpa-onnx-streaming-zipformer-en-20M-2023-02-17';

const ACTIONS = {
  play: 'playerctl play',
  pause: 'playerctl pause',
  stop: 'playerctl pause',
  next: 'playerctl next',
  previous: 'playerctl previous',
  'fast forward': 'playerctl position 15+',
  rewind: 'playerctl position 15-',
};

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
  let chunkCount = 0;
  let lastTriggerTime = 0;

  ws.on('message', (message, isBinary) => {
    if (!isBinary) {
      const config = JSON.parse(message.toString());
      if (config.sampleRate) {
        clientSampleRate = config.sampleRate;
        console.log(`[CONFIG] Initializing recognizer at ${clientSampleRate} Hz`);
        recognizer = createRecognizer(clientSampleRate);
        stream = recognizer.createStream();
      }
      return;
    }

    if (!recognizer || !stream) return;

    const int16 = new Int16Array(message.buffer, message.byteOffset, message.byteLength / 2);
    const float32 = new Float32Array(int16.length);

    let peak = 0;
    for (let i = 0; i < int16.length; i++) {
      const sample = int16[i] / 32768.0;
      float32[i] = sample;
      if (Math.abs(sample) > peak) peak = Math.abs(sample);
    }

    if (++chunkCount % 6 === 0) {
      process.stdout.write(`\r[MIC VOLUME] ${(peak * 100).toFixed(1)}%   `);
    }

    stream.acceptWaveform({ sampleRate: clientSampleRate, samples: float32 });

    while (recognizer.isReady(stream)) {
      recognizer.decode(stream);
    }

    const currentText = recognizer.getResult(stream).text.toLowerCase().trim();
    if (currentText) {
      process.stdout.write(`\r[HEARING] "${currentText}"                    `);

      // Trigger immediately as soon as a valid command word is heard (1.5s cooldown)
      const now = Date.now();
      if (now - lastTriggerTime > 1500) {
        for (const [key, cmd] of Object.entries(ACTIONS)) {
          if (currentText.includes(key)) {
            lastTriggerTime = now;
            console.log(`\n[MATCHED] "${currentText}" -> Running: ${cmd}`);
            exec(cmd, (err) => {
              if (err) console.error(`[PLAYERCTL ERROR] ${err.message}`);
            });
            ws.send(JSON.stringify({ heard: currentText, action: key }));
            recognizer.reset(stream);
            return;
          }
        }
      }
    }

    if (recognizer.isEndpoint(stream)) {
      const finalPhrase = recognizer.getResult(stream).text.toLowerCase().trim();
      if (finalPhrase) console.log(`\n[FINAL HEARD] "${finalPhrase}"`);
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
