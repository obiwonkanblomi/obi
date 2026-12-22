FROM python:3.11-slim

# videohash shells out to ffmpeg for frame sampling. yt-dlp is a
# transitive dep of videohash even when we only use local paths.
RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .

EXPOSE 5001
CMD ["python", "app.py"]
