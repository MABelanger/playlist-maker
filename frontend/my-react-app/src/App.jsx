import { useState, useRef, useEffect } from 'react';

// Automatically uses https://<YOUR_STATIC_IP>:3001 and wss://<YOUR_STATIC_IP>:3001
const HTTP_URL = window.location.origin;
const WS_URL = HTTP_URL.replace(/^http/, 'ws');

export default function App() {
  const [songs, setSongs] = useState([]);
  const [index, setIndex] = useState(0);
  const [active, setActive] = useState(false);
  const [status, setStatus] = useState('Tap Start to stream MP3s & enable voice control');
  const [lastCommand, setLastCommand] = useState('None yet');

  const audioRef = useRef(null);
  const wsRef = useRef(null);
  const audioCtxRef = useRef(null);
  const streamRef = useRef(null);
  const wakeLockRef = useRef(null);

  // 1. Fetch track list (.m3u or recursive folder) from Linux server
  useEffect(() => {
    fetch(`${HTTP_URL}/songs`)
      .then((res) => res.json())
      .then((list) => setSongs(list))
      .catch(() => setStatus('Could not load song list from server'));
  }, []);

  // 2. Auto-play when switching tracks while hands-free session is active
  useEffect(() => {
    if (active && songs.length > 0 && audioRef.current) {
      audioRef.current.play().catch(() => {});
    }
  }, [index, songs, active]);

  // Notify server which track index is currently playing (used when you say "keep")
  useEffect(() => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ currentIndex: index }));
    }
  }, [index, active]);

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

      // 3. Control the <audio> element whenever Whisper recognizes a command
      ws.onmessage = (event) => {
        const { heard, action } = JSON.parse(event.data);
        setLastCommand(`"${heard}" → ${action.toUpperCase()}`);

        const audio = audioRef.current;
        if (!audio || songs.length === 0) {
          return;
        }

        if (action === 'play') {
          audio.play();
        } else if (action === 'pause') {
          audio.pause();
        } else if (action === 'next') {
          setIndex((i) => (i + 1) % songs.length);
        } else if (action === 'previous') {
          setIndex((i) => (i - 1 + songs.length) % songs.length);
        } else if (action === 'forward') {
          audio.currentTime += 15;
        } else if (action === 'rewind') {
          audio.currentTime = Math.max(0, audio.currentTime - 15);
        } else if (action === 'middle') {
          if (Number.isFinite(audio.duration)) {
            audio.currentTime = audio.duration / 2;
          }
        } else if (action === 'keep') {
          setLastCommand(`"${heard}" → SAVED TO KEEP.M3U & NEXT`);
          setIndex((i) => (i + 1) % songs.length);
        }
      };

      ws.onerror = () => {
        setStatus('WebSocket error — check server URL');
        stopHandsFree();
      };

      ws.onclose = () => stopHandsFree();

      ws.onopen = async () => {
        try {
          if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            throw new Error('Microphone blocked! Open via https://<YOUR_IP>:3001');
          }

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
          if (audioCtx.state === 'suspended') await audioCtx.resume();
          audioCtxRef.current = audioCtx;

          const targetRate = 16000;
          ws.send(JSON.stringify({ sampleRate: targetRate }));

          const source = audioCtx.createMediaStreamSource(micStream);
          const processor = audioCtx.createScriptProcessor(4096, 1, 1);
          const ratio = audioCtx.sampleRate / targetRate;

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
          setStatus('Streaming MP3s & listening hands-free...');
          audioRef.current?.play().catch(() => {});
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

  // Stream by playlist index (0, 1, 2...)
  const currentUrl = songs[index] ? `${HTTP_URL}/stream/${index}` : '';

  return (
    <div style={{ padding: '2rem', fontFamily: 'sans-serif', textAlign: 'center', maxWidth: '420px', margin: '0 auto' }}>
      <h2>Voice MP3 Streamer</h2>
      <p style={{ color: status.includes('Error') ? '#dc2626' : '#555' }}>{status}</p>

      <div style={{ margin: '1.2rem 0', padding: '1rem', background: '#f4f4f5', borderRadius: '10px' }}>
        <strong>Now Playing ({songs.length ? `${index + 1}/${songs.length}` : '0/0'}):</strong>
        <p style={{ margin: '0.4rem 0 0.8rem', wordBreak: 'break-word' }}>
          {songs[index] || 'No MP3s loaded on server'}
        </p>
        <audio
          ref={audioRef}
          src={currentUrl}
          controls
          style={{ width: '100%' }}
          onPlay={() => {
            fetch(`${HTTP_URL}/history`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ index }),
            }).catch(() => {});
          }}
          onEnded={() => setIndex((i) => (i + 1) % songs.length)}
        />
      </div>

      <button
        onClick={active ? stopHandsFree : startHandsFree}
        style={{
          padding: '1.1rem 2.2rem',
          fontSize: '1.1rem',
          borderRadius: '12px',
          border: 'none',
          backgroundColor: active ? '#dc2626' : '#16a34a',
          color: 'white',
          cursor: 'pointer',
        }}
      >
        {active ? 'Stop Hands-Free' : 'Start Hands-Free'}
      </button>

      <p style={{ marginTop: '1rem', fontSize: '0.95rem' }}>
        <strong>Last Voice Command:</strong> {lastCommand}
      </p>
    </div>
  );
}
