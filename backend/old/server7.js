const fs = require('fs');
const sherpa = require('sherpa-onnx-node');

const MODEL_DIR = './sherpa-onnx-whisper-tiny.en';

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

const raw = fs.readFileSync('debug.pcm');
const int16 = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength / 2);
const float32 = new Float32Array(int16.length);
for (let i = 0; i < int16.length; i++) float32[i] = int16[i] / 32768.0;

const stream = recognizer.createStream();
stream.acceptWaveform({ sampleRate: 16000, samples: float32 });
recognizer.decode(stream);

console.log('WHISPER HEARD:', recognizer.getResult(stream).text);
