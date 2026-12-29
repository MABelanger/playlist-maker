# playlist-maker

```bash
yarn build; rm -rf ../../backend/dist/ ;cp -a dist/ ../../backend/
```

```bash
paplay --raw --rate=16000 --format=s16le --channels=1 debug.pcm
```

```bash
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650   -keyout key.pem -out cert.pem   -subj "/CN=192.168.X.X"   -addext "subjectAltName=IP:192.168.X.X,DNS:localhost"
```

```bash
cd backend
wget https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-whisper-base.en.tar.bz2
tar -xf sherpa-onnx-whisper-base.en.tar.bz2
```
