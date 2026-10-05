#!/usr/bin/env bash
# scripts/start_vision_server.sh — Start Vocaela-500M llama.cpp server on port 8081
set -euo pipefail

MODEL_PATH="${VOCANELA_MODEL:-/home/erich/models/Vocaela-500M-Q8_0.gguf}"
MMPROJ_PATH="${VOCANELA_MMPROJ:-/home/erich/models/mmproj-Vocaela-500M-Q8_0.gguf}"
PORT="${VISION_PORT:-8081}"
THREADS="${VISION_THREADS:-4}"
CTX_SIZE="${VISION_CTX:-2048}"
LLAMA_BIN="${LLAMA_BIN:-/home/erich/.local/bin/llama-server}"
export LD_LIBRARY_PATH="/home/erich/.local/lib/llama-cpp:${LD_LIBRARY_PATH:-}"

if [[ ! -f "$MODEL_PATH" ]]; then
  echo "ERROR: Model file not found at $MODEL_PATH"
  echo "Download from: https://huggingface.co/vocaela/Vocaela-500M-GGUF"
  exit 1
fi

if [[ ! -f "$MMPROJ_PATH" ]]; then
  echo "ERROR: Vision projection file not found at $MMPROJ_PATH"
  echo "Download from: https://huggingface.co/vocaela/Vocaela-500M-GGUF (mmproj-Vocaela-500M-Q8_0.gguf)"
  exit 1
fi

if [[ ! -x "$LLAMA_BIN" ]]; then
  echo "ERROR: llama-server not found at $LLAMA_BIN"
  exit 1
fi

echo "[vision-server] Starting Vocaela-500M on port $PORT (threads=$THREADS, ctx=$CTX_SIZE)"

exec "$LLAMA_BIN" \
  -m "$MODEL_PATH" \
  --mmproj "$MMPROJ_PATH" \
  --port "$PORT" \
  --threads "$THREADS" \
  --ctx-size "$CTX_SIZE" \
  --n-predict 64 \
  --temp 0
