import { useState, useRef, useEffect } from 'react';

// Replace with your HTTPS tunnel URL (e.g., wss://your-machine.ts.net)
const WS_URL = 'ws://localhost:3001';

export default function App() {
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState('Tap Start to connect your phone mic');
  const [lastCommand, setLastCommand] = useState('None yet');

  const wsRef = useRef(null);
  const audioCtxRef = useRef(null);
  const streamRef = useRef(null);
  const wakeLockRef = useRef(null);

  const startHandsFree = async () => {
    try {
      setStatus('Connecting to server...');
      const ws = new WebSocket(WS_URL);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      // 1. Listen for command confirmations sent back from Node.js
      ws.onmessage = (event) => {
        const data = JSON.parse(event.data);
        setLastCommand(`"${data.heard}" → ${data.action.toUpperCase()}`);
      };

      ws.onerror = () => setStatus('WebSocket error — check your wss:// URL');
      ws.onclose = () => stopHandsFree();

      // 2. Once connected, open the phone's microphone at 16kHz
      ws.onopen = async () => {
        const micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            sampleRate: 16000,
            echoCancellation: true,
            noiseSuppression: true,
          },
        });
        streamRef.current = micStream;

        const audioCtx = new AudioContext({ sampleRate: 16000 });
        audioCtxRef.current = audioCtx;

        const source = audioCtx.createMediaStreamSource(micStream);
        const processor = audioCtx.createScriptProcessor(4096, 1, 1);

        // 3. Convert browser Float32 audio into Int16 PCM and stream to Node.js
        processor.onaudioprocess = (e) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          const float32 = e.inputBuffer.getChannelData(0);
          const int16 = new Int16Array(float32.length);

          for (let i = 0; i < float32.length; i++) {
            int16[i] = Math.max(-1, Math.min(1, float32[i])) * 0x7fff;
          }
          ws.send(int16.buffer);
        };

        source.connect(processor);
        processor.connect(audioCtx.destination);

        // 4. Keep phone screen awake so iOS/Android doesn't kill the mic
        if ('wakeLock' in navigator) {
          wakeLockRef.current = await navigator.wakeLock.request('screen').catch(() => null);
        }

        setActive(true);
        setStatus('Listening hands-free... Speak a command');
      };
    } catch (err) {
      setStatus(`Error: ${err.message}`);
    }
  };

  const stopHandsFree = () => {
    wsRef.current?.close();
    audioCtxRef.current?.close();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    wakeLockRef.current?.release().catch(() => {});

    setActive(false);
    setStatus('Stopped');
  };

  // Clean up if you close the tab
  useEffect(() => () => stopHandsFree(), []);

  return (
    <div style={{ padding: '2rem', fontFamily: 'sans-serif', textAlign: 'center', maxWidth: '420px', margin: '0 auto' }}>
      <h2>Server Voice Remote</h2>
      <p style={{ color: '#555' }}>{status}</p>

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
        Commands: "play", "pause", "next", "previous", "fast forward", "rewind"
      </p>
    </div>
  );
}
