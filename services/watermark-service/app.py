"""
Obi forensic watermarking microservice.

POST /embed with multipart fields:
    file    — the image to watermark (PNG/JPEG/WebP)
    user_id — the viewer's user_id (any string)

Returns the watermarked image as PNG bytes (Content-Type: image/png).
The watermark is a 128-bit truncated SHA-256 of the user_id, embedded
via DWT+DCT using the `invisible-watermark` library. This is a fixed
16-byte payload, which keeps the watermark robust and well within the
method's capacity regardless of how long the original user_id is.

Forensic recovery: hash the suspected user's id the same way, then
compare bit-for-bit against the watermark extracted from the leaked
image. A direct string match is not the goal — a deterministic match
between a known user and the extracted bits IS.

Original stored file is never touched. The caller (Node backend)
decides whether to cache the per-viewer copy.

Run with: python app.py    (binds 0.0.0.0:5002)
"""

import hashlib
from io import BytesIO

import cv2
import numpy as np
from flask import Flask, request, Response, jsonify
from imwatermark import WatermarkEncoder

app = Flask(__name__)

# 200MB upper bound. Most posts are <10MB but burst-uploaded RAWs
# could exceed that — reject loudly rather than OOM the container.
MAX_BYTES = 200 * 1024 * 1024

# 'dwtDct' is the fastest of the three methods and survives JPEG
# recompression / mild crops / resizes — the realistic threat model
# for a screenshot-and-repost leak. 'rivaGan' is more robust but
# adds a torch dep and a ~200ms per-image cold path.
ENCODE_METHOD = "dwtDct"
PAYLOAD_BITS = 128  # = 16 bytes — the SHA-256 prefix we embed.


def user_id_to_payload(user_id: str) -> bytes:
    """Map an arbitrary user_id to a fixed 16-byte forensic payload."""
    digest = hashlib.sha256(user_id.encode("utf-8")).digest()
    return digest[:16]


@app.get("/health")
def health():
    return {"ok": True, "service": "watermark"}


@app.post("/embed")
def embed():
    if "file" not in request.files:
        return jsonify({"error": "missing 'file' multipart field"}), 400
    user_id = request.form.get("user_id")
    if not user_id:
        return jsonify({"error": "missing 'user_id' form field"}), 400

    f = request.files["file"]
    blob = f.read()
    if len(blob) > MAX_BYTES:
        return jsonify({"error": f"file too large (>{MAX_BYTES} bytes)"}), 413

    # Decode with OpenCV (BGR order — what the watermark lib expects).
    # IMREAD_UNCHANGED keeps alpha if present; we strip it before
    # encode since invisible-watermark works on 3-channel arrays.
    nparr = np.frombuffer(blob, np.uint8)
    img = cv2.imdecode(nparr, cv2.IMREAD_UNCHANGED)
    if img is None:
        return jsonify({"error": "could not decode image"}), 400
    if img.ndim == 2:
        img = cv2.cvtColor(img, cv2.COLOR_GRAY2BGR)
    elif img.shape[2] == 4:
        img = cv2.cvtColor(img, cv2.COLOR_BGRA2BGR)

    # The DWT method needs each dimension to be roughly >= 256 to
    # carry a 128-bit payload reliably. For tiny avatars / thumbs
    # the watermark would be lossy enough to be useless, so we
    # pass the image through unchanged and signal that to the caller.
    h, w = img.shape[:2]
    if min(h, w) < 256:
        # Re-encode through PNG to normalize output type and let
        # the caller still get a usable bytestream.
        ok, png = cv2.imencode(".png", img)
        if not ok:
            return jsonify({"error": "could not re-encode"}), 500
        resp = Response(png.tobytes(), mimetype="image/png")
        resp.headers["X-Watermark"] = "skipped-too-small"
        return resp

    payload = user_id_to_payload(user_id)
    encoder = WatermarkEncoder()
    encoder.set_watermark("bytes", payload)
    try:
        encoded = encoder.encode(img, ENCODE_METHOD)
    except Exception as e:
        return jsonify({"error": f"encode failed: {e}"}), 500

    ok, png = cv2.imencode(".png", encoded)
    if not ok:
        return jsonify({"error": "could not encode PNG"}), 500

    resp = Response(png.tobytes(), mimetype="image/png")
    resp.headers["X-Watermark"] = "embedded"
    resp.headers["X-Watermark-Method"] = ENCODE_METHOD
    resp.headers["X-Watermark-Bits"] = str(PAYLOAD_BITS)
    return resp


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5002, threaded=True)
