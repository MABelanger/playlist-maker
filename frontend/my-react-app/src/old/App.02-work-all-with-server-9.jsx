import { useState, useRef, useEffect } from 'react';

// Use ws://localhost:3001 when testing on the same PC, or replace with your wss:// tunnel URL on your phone
const WS_URL =
  window.location.hostname === 'localhost'
    ? 'ws://localhost:3001'
    : 'wss://YOUR_SERVER_DOMAIN';

export default function App() {
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState('Tap Start to connect your mic');
  const [lastCommand, setLastCommand] = useState('None yet');

  const wsRef = useRef(null);
  const audioCtxRef = useRef(null);
  const streamRef = useRef(null);
  const wakeLockRef = useRef(null);

  const stopHandsFree = () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.close();
    }
    wsRef.current = null;

    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      audioCtxRef.current.close().catch(() => {});
    }
    audioCtxRef.current = null;

    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;

    wakeLockRef.current?.release().catch(() => {});
    wakeLockRef.current = null;

    setActive(false);
  };

  const startHandsFree = async () => {
    try {
      setStatus('Connecting to server...');
      const ws = new WebSocket(WS_URL);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onmessage = (event) => {
        const data = JSON.parse(event.data);
        setLastCommand(`"${data.heard}" → ${data.action.toUpperCase()}`);
      };

      ws.onerror = () => {
        setStatus('WebSocket error — check that server.js is running and URL is valid');
        stopHandsFree();
      };

      ws.onclose = () => {
        stopHandsFree();
      };

      ws.onopen = async () => {
        try {
          if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            throw new Error(
              'Microphone blocked by browser! Open this page via http://localhost:5173 or an https:// tunnel URL.'
            );
          }

          setStatus('Requesting microphone permission...');
          // Disable browser audio processing so music playback doesn't warp or chop your voice
          const micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              channelCount: 1,
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            },
          });
          streamRef.current = micStream;

          const audioCtx = new AudioContext();
          if (audioCtx.state === 'suspended') {
            await audioCtx.resume();
          }
          audioCtxRef.current = audioCtx;

          // Explicitly tell Node.js we are streaming 16000 Hz audio
          const targetRate = 16000;
          ws.send(JSON.stringify({ sampleRate: targetRate }));

          const source = audioCtx.createMediaStreamSource(micStream);
          const processor = audioCtx.createScriptProcessor(4096, 1, 1);
          const ratio = audioCtx.sampleRate / targetRate;

          // Downsample from hardware rate (44100/48000 Hz) to 16000 Hz Int16 PCM
          processor.onaudioprocess = (e) => {
            if (ws.readyState !== WebSocket.OPEN) return;
            const input = e.inputBuffer.getChannelData(0);
            const newLength = Math.round(input.length / ratio);
            const int16 = new Int16Array(newLength);

            for (let i = 0; i < newLength; i++) {
              const start = Math.floor(i * ratio);
              const end = Math.min(Math.floor((i + 1) * ratio), input.length);
              let sum = 0;
              let count = 0;
              for (let j = start; j < end; j++) {
                sum += input[j];
                count++;
              }
              const sample = count > 0 ? sum / count : 0;
              int16[i] = Math.max(-1, Math.min(1, sample)) * 0x7fff;
            }

            ws.send(int16.buffer);
          };

          source.connect(processor);
          processor.connect(audioCtx.destination);

          if ('wakeLock' in navigator) {
            wakeLockRef.current = await navigator.wakeLock.request('screen').catch(() => null);
          }

          setActive(true);
          setStatus(`Listening at 16000 Hz (raw mic)... Speak a command`);
        } catch (err) {
          setStatus(`Mic Error: ${err.message}`);
          stopHandsFree();
        }
      };
    } catch (err) {
      setStatus(`Connection Error: ${err.message}`);
      stopHandsFree();
    }
  };

  useEffect(() => () => stopHandsFree(), []);

  return (
    <div style={{ padding: '2rem', fontFamily: 'sans-serif', textAlign: 'center', maxWidth: '420px', margin: '0 auto' }}>
      <h2>Server Voice Remote (Raw 16 kHz)</h2>
      <p style={{ color: status.includes('Error') ? '#dc2626' : '#555', fontWeight: status.includes('Error') ? 'bold' : 'normal' }}>
        {status}
      </p>

      <button
        onClick={active ? stopHandsFree : startHandsFree}
        style={{
          padding: '1.2rem 2.5rem',
          fontSize: '1.2rem',
          borderRadius: '12px',
          border: 'none',
          backgroundColor: active ? '#dc2626' : '#16a34a',
          color: 'white',
          cursor: 'pointer',
          margin: '1rem 0',
        }}
      >
        {active ? 'Stop Listening' : 'Start Hands-Free'}
      </button>

      <div style={{ marginTop: '1.5rem', padding: '1rem', background: '#f4f4f5', borderRadius: '8px' }}>
        <strong>Last Executed Command:</strong>
        <p style={{ fontSize: '1.1rem', margin: '0.5rem 0 0' }}>{lastCommand}</p>
      </div>

      <p style={{ fontSize: '0.85rem', color: '#666', marginTop: '1.5rem' }}>
        Commands: "play", "pause", "stop", "next", "previous", "fast forward", "rewind"
      </p>
    </div>
  );
}
