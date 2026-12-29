const express = require('express');
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');
const { exec } = require('child_process');
const sherpa = require('sherpa-onnx-node');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const MODEL_DIR = './sherpa-onnx-whisper-tiny.en';

// Set to true to save incoming 16kHz PCM audio to debug.pcm (set false when done debugging)
const RECORD_DEBUG_PCM = true;

// Map normal English words to Linux playerctl commands
const ACTIONS = [
  { pattern: /\b(play)\b/, cmd: 'playerctl play', label: 'play' },
  { pattern: /\b(pause|stop)\b/, cmd: 'playerctl pause', label: 'pause' },
  { pattern: /\b(next)\b/, cmd: 'playerctl next', label: 'next' },
  { pattern: /\b(previous|back)\b/, cmd: 'playerctl previous', label: 'previous' },
  { pattern: /\b(fast forward|forward|skip)\b/, cmd: 'playerctl position 15+', label: 'fast forward' },
  { pattern: /\b(rewind)\b/, cmd: 'playerctl position 15-', label: 'rewind' },
];

// Initialize offline Whisper recognizer
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    whisper: {
      encoder: `${MODEL_DIR}/tiny.en-encoder.int8.onnx`,
      decoder: `${MODEL_DIR}/tiny.en-decoder.int8.onnx`,
      language: 'en',
      task: 'transcribe',
    },
    tokens: `${MODEL_DIR}/tiny.en-tokens.txt`,
    numThreads: 2,
  },
});

// Voice Activity Detection (VAD) settings at 16,000 Hz
const SPEECH_THRESHOLD = 0.04; // Volume level that counts as speaking (raise to 0.08 if background noise triggers)
const SILENCE_LIMIT_SAMPLES = 16000 * 0.55; // 0.55 seconds of silence ends the utterance
const MIN_SPEECH_SAMPLES = 16000 * 0.25; // Ignore tiny clicks shorter than 0.25s
const MAX_BUFFER_SAMPLES = 16000 * 5; // Cap utterances at 5 seconds

wss.on('connection', (ws) => {
  console.log('\n[CONNECTED] Client mic connected');
  const pcmFile = RECORD_DEBUG_PCM ? fs.createWriteStream('debug.pcm') : null;

  let audioChunks = [];
  let totalSamples = 0;
  let isSpeaking = false;
  let silentSamples = 0;

  ws.on('message', (message, isBinary) => {
    if (!isBinary) return;

    // Write incoming 16kHz Int16 PCM bytes to debug.pcm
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

    // Check if you are currently speaking or silent
    if (peak > SPEECH_THRESHOLD) {
      if (!isSpeaking) {
        isSpeaking = true;
        process.stdout.write('\r[LISTENING] Speaking detected...          ');
      }
      silentSamples = 0;
      audioChunks.push(float32);
      totalSamples += float32.length;
    } else if (isSpeaking) {
      // Keep recording trailing silence until you finish your word
      audioChunks.push(float32);
      totalSamples += float32.length;
      silentSamples += float32.length;

      if (silentSamples >= SILENCE_LIMIT_SAMPLES || totalSamples >= MAX_BUFFER_SAMPLES) {
        isSpeaking = false;

        if (totalSamples >= MIN_SPEECH_SAMPLES) {
          // Merge buffered chunks into one Float32Array for Whisper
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

        // Reset buffer for next command
        audioChunks = [];
        totalSamples = 0;
        silentSamples = 0;
      }
    }
  });

  ws.on('close', () => {
    if (pcmFile) pcmFile.end();
    console.log('\n[DISCONNECTED] Client mic disconnected (debug.pcm saved)');
  });
});

server.listen(3001, '0.0.0.0', () => {
  console.log('Whisper voice server ready on port 3001');
});
