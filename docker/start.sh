#!/bin/sh
# Starts the library. With AUTHORIZED_KEYS set (public keys, one per line), sshd runs alongside it
# on port 2222 for those keys, logging in as library: rsync and sftp into /data, or a shell to run
# tools such as `node /app/tools/storygraph.mjs`.
set -e
if [ -n "$AUTHORIZED_KEYS" ]; then
	mkdir -p "$HOME/.ssh" /data/.ssh-host-keys
	printf '%s\n' "$AUTHORIZED_KEYS" > "$HOME/.ssh/authorized_keys"
	chmod 700 "$HOME/.ssh"
	chmod 600 "$HOME/.ssh/authorized_keys"
	# Kept in the data volume so it survives new images (no "host key changed" warnings).
	key=/data/.ssh-host-keys/ssh_host_ed25519_key
	[ -f "$key" ] || ssh-keygen -q -t ed25519 -N '' -f "$key"
	ln -sfn /data "$HOME/data"
	/usr/sbin/sshd -f /app/docker/sshd_config -D -e &
else
	echo 'AUTHORIZED_KEYS is not set, so there is no ssh access (rsync, sftp) to this container.' >&2
fi
exec node ./build/index.js
