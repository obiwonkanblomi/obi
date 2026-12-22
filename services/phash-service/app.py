"""
Obi perceptual-hashing microservice.

Single endpoint: POST /hash with a multipart 'file' field. Detects
image vs. video from the content-type and runs the matching pHash
implementation:

    image -> imagehash.phash(...)   -> 16-hex-char string
    video -> videohash.VideoHash    -> 16-hex-char string

The response is intentionally minimal so the Node backend can
spread it directly into a SQL row:

    {"phash_image": "...", "phash_video": null}

Only the populated field is non-null. If detection or hashing
fails the field comes back null and a "warning" string is included
so the Node side can log it without 500-ing the user's post.

Run with: python app.py    (binds 0.0.0.0:5001)
Or in Docker: see Dockerfile (same entrypoint).
"""

import os
import tempfile
from io import BytesIO

from flask import Flask, request, jsonify
from PIL import Image
import imagehash

app = Flask(__name__)

IMAGE_MIMES = {"image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp"}
VIDEO_MIMES = {"video/mp4", "video/quicktime", "video/webm", "video/x-matroska"}

# Per-request size guard. Hashing is in-memory for images so an
# unbounded body would OOM the container. 200MB covers any normal
# post media; oversize videos are rejected before we even open them.
MAX_BYTES = 200 * 1024 * 1024


@app.get("/health")
def health():
    return {"ok": True, "service": "phash"}


@app.post("/hash")
def hash_file():
    if "file" not in request.files:
        return jsonify({"error": "missing 'file' multipart field"}), 400

    f = request.files["file"]
    blob = f.read()
    if len(blob) > MAX_BYTES:
        return jsonify({"error": f"file too large (>{MAX_BYTES} bytes)"}), 413

    mime = (f.mimetype or "").lower()
    # Trust mimetype first; fall back to extension sniff if blank.
    if not mime and f.filename:
        ext = os.path.splitext(f.filename)[1].lower()
        if ext in {".jpg", ".jpeg"}: mime = "image/jpeg"
        elif ext == ".png":          mime = "image/png"
        elif ext == ".webp":         mime = "image/webp"
        elif ext == ".gif":          mime = "image/gif"
        elif ext == ".mp4":          mime = "video/mp4"
        elif ext == ".mov":          mime = "video/quicktime"
        elif ext == ".webm":         mime = "video/webm"

    if mime in IMAGE_MIMES:
        try:
            img = Image.open(BytesIO(blob))
            # Multi-region pHash. The full-image hash alone is fragile
            # against the common bypass of "screenshot with browser
            # chrome / bars around the actual content" — the bars
            # shift the DCT enough to push Hamming distance past the
            # match threshold. By also hashing two center crops (80%
            # and 60%), one of the variants strips a typical border
            # and matches the original. Match logic on the Node side
            # is: hit if ANY pair (orig variants × candidate variants)
            # is within threshold.
            full   = str(imagehash.phash(img))
            w, h_   = img.size
            crop80 = img.crop((int(w*0.10), int(h_*0.10), int(w*0.90), int(h_*0.90)))
            crop60 = img.crop((int(w*0.20), int(h_*0.20), int(w*0.80), int(h_*0.80)))
            h80    = str(imagehash.phash(crop80))
            h60    = str(imagehash.phash(crop60))
            return jsonify({
                # Primary stays as the full-image hash — backwards
                # compatible with the existing /verify endpoint and
                # the certificate PDF that quote a single pHash.
                "phash_image": full,
                "phash_image_variants": [full, h80, h60],
                "phash_video": None,
            })
        except Exception as e:
            return jsonify({
                "phash_image": None, "phash_video": None,
                "warning": f"image hash failed: {e}",
            })

    if mime in VIDEO_MIMES:
        # videohash needs a file on disk (it samples frames via
        # ffmpeg internally). Write to a tmp file, hash, delete.
        # path= keeps videohash from trying to download from a URL.
        try:
            from videohash import VideoHash
        except Exception as e:
            return jsonify({
                "phash_image": None, "phash_video": None,
                "warning": f"videohash unavailable: {e}",
            })
        tmp = tempfile.NamedTemporaryFile(suffix=os.path.splitext(f.filename or "")[1] or ".mp4", delete=False)
        try:
            tmp.write(blob)
            tmp.close()
            vh = VideoHash(path=tmp.name)
            h = vh.hash_hex  # 64+ bit hex digest
            try: vh.delete_storage_path()
            except Exception: pass
            return jsonify({"phash_image": None, "phash_video": h})
        except Exception as e:
            return jsonify({
                "phash_image": None, "phash_video": None,
                "warning": f"video hash failed: {e}",
            })
        finally:
            try: os.unlink(tmp.name)
            except Exception: pass

    return jsonify({
        "phash_image": None, "phash_video": None,
        "warning": f"unsupported mime: {mime or 'unknown'}",
    })


if __name__ == "__main__":
    # Threaded so the Node backend can fan multiple uploads through
    # in parallel — Pillow releases the GIL during decoding so this
    # is real concurrency on multi-core hosts.
    app.run(host="0.0.0.0", port=5001, threaded=True)
