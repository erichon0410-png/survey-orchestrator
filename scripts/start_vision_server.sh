#!/usr/bin/env bash
# scripts/start_vision_server.sh — Start Vocaela-500M llama.cpp server on port 8081
set -euo pipefail

MODEL_PATH="${VOCANELA_MODEL:-/home/erich/models/vocaela-500m-q4_k_m.gguf}"
PORT="${VISION_PORT:-8081}"
THREADS="${VISION_THREADS:-4}"
CTX_SIZE="${VISION_CTX:-2048}"

if [[ ! -f "$MODEL_PATH" ]]; then
  echo "ERROR: Model file not found at $MODEL_PATH"
  echo "Download from: https://huggingface.co/vocaela/Vocaela-500M-GGUF"
  exit 1
fi

echo "[vision-server] Starting Vocaela-500M on port $PORT (threads=$THREADS, ctx=$CTX_SIZE)"

exec llama-server \
  -m "$MODEL_PATH" \
  --port "$PORT" \
  --threads "$THREADS" \
  --ctx-size "$CTX_SIZE" \
  --n-predict 64 \
  --temp 0 \
  --no-mmap
