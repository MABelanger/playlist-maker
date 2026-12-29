openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
  -keyout key.pem -out cert.pem \
  -subj "/CN=192.168.10.176" \
  -addext "subjectAltName=IP:192.168.10.176,DNS:localhost"

