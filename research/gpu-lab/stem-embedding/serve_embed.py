#!/usr/bin/env python3
"""Lightweight local OpenAI-compatible /v1/embeddings server for mangekyo-stem-embed-v1.

Runs on Apple Silicon M4 (MPS) or CPU with Matryoshka dimension support (512 / 256 / 128)
and L2 normalization. Strictly binds loopback by default (127.0.0.1:4391).

Usage:
  uv run --python 3.12 --with sentence-transformers --with torch \
    python3 research/gpu-lab/stem-embedding/serve_embed.py \
      --model research/gpu-lab/stem-embedding/artifacts/mangekyo-stem-embed-v1 \
      --port 4391
"""
from __future__ import annotations

import argparse
import json
import math
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, help="Local path or HF model id for mangekyo-stem-embed-v1")
    ap.add_argument("--model-name", default="mangekyo-stem-embed-v1")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=4391)
    ap.add_argument("--device", default="auto", choices=["auto", "mps", "cuda", "cpu"])
    args = ap.parse_args()

    import torch
    from sentence_transformers import SentenceTransformer

    device = args.device
    if device == "auto":
        device = "cuda" if torch.cuda.is_available() else ("mps" if torch.backends.mps.is_available() else "cpu")

    model = SentenceTransformer(str(Path(args.model)), device=device)
    model_dim = model.get_sentence_embedding_dimension()
    print(f"[stem-embed] loaded {args.model_name} (dim={model_dim}) on {device} -> http://{args.host}:{args.port}/v1/embeddings", flush=True)

    class Handler(BaseHTTPRequestHandler):
        def _send(self, status: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path == "/health":
                self._send(200, {"ok": True, "model": args.model_name, "dim": model_dim, "device": device})
                return
            self._send(404, {"error": "not found"})

        def do_POST(self) -> None:
            if self.path not in ("/v1/embeddings", "/embeddings"):
                self._send(404, {"error": "not found"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(min(length, 2_000_000)).decode("utf-8"))
                inp = body.get("input")
                texts = [inp] if isinstance(inp, str) else list(inp) if isinstance(inp, list) else []
                if not texts or not all(isinstance(t, str) for t in texts):
                    self._send(400, {"error": "invalid input"})
                    return
                dim_req = body.get("dimensions")
                trunc = int(dim_req) if isinstance(dim_req, int) and 32 <= dim_req <= model_dim else None
                vecs = model.encode(texts, normalize_embeddings=False, convert_to_numpy=True, show_progress_bar=False)
                data = []
                for idx, v in enumerate(vecs):
                    arr = v[:trunc].tolist() if trunc else v.tolist()
                    nrm = math.sqrt(sum(x * x for x in arr)) or 1e-12
                    data.append({"object": "embedding", "index": idx, "embedding": [round(x / nrm, 6) for x in arr]})
                self._send(200, {"object": "list", "model": args.model_name, "data": data})
            except Exception as exc:
                self._send(500, {"error": str(exc)})

        def log_message(self, fmt: str, *msg_args: Any) -> None:
            return

    ThreadingHTTPServer((args.host, args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
