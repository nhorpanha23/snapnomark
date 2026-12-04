FROM node:20-slim

WORKDIR /app

# Install Python, pip, ffmpeg, curl, unzip, Deno (yt-dlp JS runtime), and latest yt-dlp
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    ffmpeg \
    curl \
    unzip \
    ca-certificates \
  && pip3 install --no-cache-dir --break-system-packages -U yt-dlp \
  && curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh \
  && rm -rf /var/lib/apt/lists/*

# Install Node.js dependencies
COPY package.json ./
RUN npm install --omit=dev

# Copy application files
COPY index.html server.js ads.txt ./

EXPOSE 3000

CMD ["node", "server.js"]
