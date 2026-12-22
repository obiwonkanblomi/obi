FROM python:3.11-slim

# OpenCV headless needs libgl/glib at runtime even though we never
# touch a window. Skipping them produces a confusing "libGL.so.1
# not found" on import.
RUN apt-get update && apt-get install -y --no-install-recommends \
        libgl1 libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py .

EXPOSE 5002
CMD ["python", "app.py"]
