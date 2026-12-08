# The library server. Its data (database, files, rules) lives in the /data volume.

FROM node:24-trixie-slim AS build
# For native modules (better-sqlite3) when no prebuilt binary fits the platform.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
	&& rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:24-trixie-slim
# pdftotext for PDFs' text; ImageMagick 7 (`magick`) for card thumbnails; sshd and rsync for
# getting files in and out (only run when AUTHORIZED_KEYS is set: docker/start.sh).
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils imagemagick ca-certificates \
		openssh-server rsync \
	&& rm -rf /var/lib/apt/lists/* \
	# The app and sshd run as "library" (the image's node user, uid 1000, renamed): it can write to
	# /data, and run but not change /app (copied in as root). Its password is locked ("!"), which
	# also refuses ssh key logins; "*" means no password, but not locked.
	&& usermod -l library -d /home/library -m node && groupmod -n library node \
	&& usermod -p '*' library \
	&& mkdir -p /run/sshd
WORKDIR /app
COPY --from=build /app/build build
COPY --from=build /app/node_modules node_modules
COPY package.json Modelfile ./
# fetch-models.mjs (for the ollama-models service) and the StoryGraph tool.
COPY tools tools
COPY docker docker
# Made here so a new volume mounted on it starts out owned by library.
RUN mkdir /data && chown library:library /data
VOLUME /data
ENV NODE_ENV=production DATA_DIR=/data PORT=3000
EXPOSE 3000 2222
USER library
CMD ["sh", "/app/docker/start.sh"]
