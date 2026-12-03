#!/usr/bin/env python3
"""Lightweight local OpenAI-compatible /v1/embeddings server for Mangekyo STEM embeddings.

Supports both `mangekyo-stem-embed-qwen3-06b` (Qwen3-Embedding-0.6B, asymmetric query
instruction + Matryoshka 1024/512/256d) and `mangekyo-stem-embed-v1` (bge-small-zh-v1.5).
Runs on Apple Silicon M4 (MPS), CUDA, or CPU with thread-safe inference and L2 normalization.
Strictly binds loopback by default (127.0.0.1:4391).
"""
from __future__ import annotations

import argparse
import json
import math
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

DEFAULT_QWEN3_QUERY_PREFIX = (
    "Instruct: 检索同知识点同构题、等价概念别名或对应的错因结晶规律，并区分表面相似但机制不同的易混概念\nQuery: "
)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, help="Local path or HF model id")
    ap.add_argument("--model-name", default="mangekyo-stem-embed-qwen3-06b")
    ap.add_argument("--default-dim", type=int, default=512, help="Default Matryoshka output dimension (0 = full)")
    ap.add_argument("--query-prefix", default=None, help="Prefix prepended when input_type=='query' (auto for qwen3)")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=4391)
    ap.add_argument("--device", default="auto", choices=["auto", "mps", "cuda", "cpu"])
    ap.add_argument("--dtype", default="auto", choices=["auto", "fp16", "bf16", "fp32"])
    args = ap.parse_args()

    import torch
    from sentence_transformers import SentenceTransformer

    device = args.device
    if device == "auto":
        device = "cuda" if torch.cuda.is_available() else ("mps" if torch.backends.mps.is_available() else "cpu")

    dtype_map = {"fp16": torch.float16, "bf16": torch.bfloat16, "fp32": torch.float32}
    if args.dtype == "auto":
        torch_dtype = torch.float16 if device in ("mps", "cuda") else torch.float32
    else:
        torch_dtype = dtype_map[args.dtype]

    query_prefix = args.query_prefix
    if query_prefix is None and "qwen3" in args.model_name.lower():
        query_prefix = DEFAULT_QWEN3_QUERY_PREFIX

    model = SentenceTransformer(
        str(Path(args.model)),
        device=device,
        model_kwargs={"torch_dtype": torch_dtype},
    )
    model_dim = int(model.get_sentence_embedding_dimension() or 0)
    default_dim = args.default_dim if (args.default_dim and 32 <= args.default_dim <= model_dim) else model_dim
    encode_lock = threading.Lock()
    print(
        f"[stem-embed] loaded {args.model_name} (native={model_dim}d, default={default_dim}d, dtype={torch_dtype}, query_prefix={'on' if query_prefix else 'off'}) "
        f"on {device} -> http://{args.host}:{args.port}/v1/embeddings",
        flush=True,
    )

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
                self._send(200, {
                    "ok": True,
                    "model": args.model_name,
                    "native_dim": model_dim,
                    "dim": default_dim,
                    "device": device,
                    "query_prefix": bool(query_prefix),
                })
                return
            self._send(404, {"error": "not found"})

        def do_POST(self) -> None:
            if self.path not in ("/v1/embeddings", "/embeddings"):
                self._send(404, {"error": "not found"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(min(length, 4_000_000)).decode("utf-8"))
                inp = body.get("input")
                texts = [inp] if isinstance(inp, str) else list(inp) if isinstance(inp, list) else []
                if not texts or not all(isinstance(t, str) for t in texts):
                    self._send(400, {"error": "invalid input"})
                    return
                is_query = body.get("input_type") == "query"
                if is_query and query_prefix:
                    texts = [t if t.startswith("Instruct:") else query_prefix + t for t in texts]
                dim_req = body.get("dimensions")
                trunc = int(dim_req) if isinstance(dim_req, int) and 32 <= dim_req <= model_dim else default_dim
                with encode_lock:
                    vecs = model.encode(
                        texts,
                        batch_size=16,
                        normalize_embeddings=False,
                        convert_to_numpy=True,
                        show_progress_bar=False,
                    )
                data = []
                for idx, v in enumerate(vecs):
                    arr = v[:trunc].tolist() if trunc and trunc < len(v) else v.tolist()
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
