const express = require('express');
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');
const { exec } = require('child_process');
const sherpa = require('sherpa-onnx-node');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Upgraded from tiny.en to base.en for sharper single-word & accent accuracy
const MODEL_DIR = './sherpa-onnx-whisper-base.en';

// wget https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-tiny.en.tar.bz2

// Set to true to record incoming 16kHz PCM audio to debug.pcm (set false when done debugging)
const RECORD_DEBUG_PCM = true;

const ACTIONS = [
  { pattern: /\b(play|lately|lay|clay)\b/, cmd: 'playerctl play', label: 'play' },
  { pattern: /\b(pause|stop|boss)\b/, cmd: 'playerctl pause', label: 'pause' },
  { pattern: /\b(next)\b/, cmd: 'playerctl next', label: 'next' },
  { pattern: /\b(previous|back)\b/, cmd: 'playerctl previous', label: 'previous' },
  { pattern: /\b(fast forward|forward|skip)\b/, cmd: 'playerctl position 15+', label: 'fast forward' },
  { pattern: /\b(rewind)\b/, cmd: 'playerctl position 15-', label: 'rewind' },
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

// const SPEECH_THRESHOLD = 0.04;
SPEECH_THRESHOLD = 0.20;
const SILENCE_LIMIT_SAMPLES = 16000 * 0.7; // 0.7s trailing silence
const MIN_SPEECH_SAMPLES = 16000 * 0.25;
const MAX_BUFFER_SAMPLES = 16000 * 5;
const PRE_ROLL_CHUNKS = 3; // Keep ~0.4s of audio BEFORE speech starts so opening letters ("p", "f") aren't clipped

wss.on('connection', (ws) => {
  console.log('\n[CONNECTED] Client mic connected');
  const pcmFile = RECORD_DEBUG_PCM ? fs.createWriteStream('debug.pcm') : null;

  let preRoll = [];
  let audioChunks = [];
  let totalSamples = 0;
  let isSpeaking = false;
  let silentSamples = 0;

  ws.on('message', (message, isBinary) => {
    if (!isBinary) return;

    // Ensure exact 2-byte alignment for Int16 PCM samples
    const alignedBuffer = Buffer.from(message);
    const sampleCount = Math.floor(alignedBuffer.byteLength / 2);
    if (sampleCount === 0) return;

    // Save raw 16kHz Int16 PCM bytes to debug.pcm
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
        // Prepend saved pre-roll chunks so the opening consonant ("p" in play) is preserved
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
              if (entry.pattern.test(text)) {
                console.log(`[EXECUTING] ${entry.cmd}`);
                exec(entry.cmd, (err) => {
                  if (err) console.error(`[PLAYERCTL ERROR] ${err.message}`);
                });
                ws.send(JSON.stringify({ heard: text, action: entry.label }));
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
      // Continuously maintain a tiny rolling pre-roll buffer while silent
      preRoll.push(float32);
      if (preRoll.length > PRE_ROLL_CHUNKS) preRoll.shift();
    }
  });

  ws.on('close', () => {
    if (pcmFile) pcmFile.end();
    console.log('\n[DISCONNECTED] Client mic disconnected (debug.pcm saved)');
  });
});

server.listen(3001, '0.0.0.0', () => {
  console.log('Whisper base.en voice server ready on port 3001');
});
