#!/usr/bin/env bash
# Creates and publishes an extra Mailflare installation next to one that already runs.
# Works with the bash 3.2 that macOS ships. See docs/deploy-docker.md.
#
#   instance.sh create  <name> <https://mail.example.com> [port]
#   instance.sh start   <name>     start on http://127.0.0.1:<port> only
#   instance.sh publish <name>     add the Cloudflare tunnel, once an admin exists
#   instance.sh backup  <name>     stop, copy the data and the settings, start again
#   instance.sh restore <name> <backup folder>
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="${MAILFLARE_INSTANCES_DIR:-$HOME/mailflare-instances}"
MAILFLARE_IMAGE="${MAILFLARE_IMAGE:-ghcr.io/coworkinc/mailflare:0.7.3}"
CLOUDFLARED_IMAGE="${CLOUDFLARED_IMAGE:-cloudflare/cloudflared:2026.12.2}"

die() { echo "error: $*" >&2; exit 1; }
usage() { sed -n '5,9p' "$0" | sed 's/^# *//'; exit 1; }

# Tries to connect; a refused connection means nothing listens there.
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
setting() { sed -n "s/^$1=//p" "$DIR/.env" | tail -1; }
compose() { (cd "$DIR" && docker compose "$@"); }

open_instance() {
	[ -f "$DIR/.env" ] || die "there is no instance \"$NAME\" in $ROOT"
	PORT="$(setting LOCAL_PORT)"
}

create() {
	local url="$1" port="${2:-}" host
	case "$url" in https://*) ;; *) die "the public address must start with https://" ;; esac
	url="${url%/}"
	host="${url#https://}"
	case "$host" in *[!a-zA-Z0-9.-]*|"") die "give only the host, such as https://mail.example.com" ;; esac

	[ ! -e "$DIR" ] || die "$DIR already exists"
	# A project or volume with this name belongs to another installation: starting would take it over.
	[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$NAME")" ] || die "a Compose project named \"$NAME\" already has containers; pick another name"
	[ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$NAME")" ] || die "a Compose project named \"$NAME\" already has data; pick another name"

	if [ -n "$port" ]; then
		case "$port" in *[!0-9]*) die "the port must be a number" ;; esac
		! port_busy "$port" || die "port $port is in use"
	else
		port=3001
		while port_busy "$port"; do port=$((port + 1)); done
	fi

	umask 077
	mkdir -p "$DIR"
	cp "$HERE/docker-compose.yml" "$DIR/docker-compose.yml"
	cat > "$DIR/.env" <<-EOF
		INSTANCE=$NAME
		LOCAL_PORT=$port
		APP_URL=$url
		MAILFLARE_IMAGE=$MAILFLARE_IMAGE
		CLOUDFLARED_IMAGE=$CLOUDFLARED_IMAGE
	EOF
	cat > "$DIR/mailflare.env" <<-EOF
		# Settings of this installation only. Do not copy secrets from another one.
		# After a change: cd "$DIR" && docker compose up -d

		# Shared with this installation's own relay Worker (mailflare-relay-$NAME).
		INBOUND_WEBHOOK_SECRET=$(openssl rand -hex 32)
		INBOUND_REQUIRE_SIGNED_HEADERS=1

		# Rules this installation creates must target its own relay, not the other one's.
		CF_EMAIL_WORKER_NAME=mailflare-relay-$NAME

		# Outgoing mail: fill in one of the two before you open /setup.
		# Keep the quotes; percent-encode special characters in the password.
		#SMTP_URL='smtps://user:password@smtp.example.com:465'
		# The token should cover only this installation's zone.
		#CF_ACCOUNT_ID=
		#CF_TOKEN=
	EOF
	echo "Created $DIR (local port $port)."
	echo "Next: set outgoing mail in $DIR/mailflare.env, then run: $0 start $NAME"
}

wait_ready() {
	local tries=0
	until curl -fsS -m 3 "http://127.0.0.1:$PORT/api/setup/status" >/dev/null 2>&1; do
		tries=$((tries + 1))
		[ "$tries" -lt 60 ] || die "it did not answer in time; see: cd \"$DIR\" && docker compose logs mailflare"
		sleep 1
	done
}

start() {
	grep -qE '^(SMTP_URL|CF_TOKEN)=.' "$DIR/mailflare.env" || die "set SMTP_URL, or CF_ACCOUNT_ID and CF_TOKEN, in $DIR/mailflare.env first; setup needs it"
	compose up -d
	wait_ready
	echo "Running on http://127.0.0.1:$PORT, reachable from this computer only."
	has_admin || echo "Create the admin account at http://127.0.0.1:$PORT/setup (not in Safari), then run: $0 publish $NAME"
}

status() { curl -fsS -m 5 "http://127.0.0.1:$PORT/api/setup/status"; }
has_admin() { case "$(status)" in *'"hasAdminAccount":true'*) ;; *) return 1 ;; esac; }

publish() {
	local token url want got tries=0
	wait_ready
	has_admin || die "there is no admin account yet. Create it at http://127.0.0.1:$PORT/setup first: on a public address, the first visitor could take it"

	if [ -z "$(setting TUNNEL_TOKEN)" ]; then
		printf 'Token of the NEW tunnel (hidden): '
		read -rs token
		echo
		# Accept the whole install command as the dashboard shows it, and keep the last word.
		token="${token##* }"
		case "$(printf '%s' "$token" | openssl base64 -d -A 2>/dev/null || true)" in
			*'"t":'*) ;;
			*) die "that is not a Cloudflare tunnel token" ;;
		esac
		printf 'TUNNEL_TOKEN=%s\nCOMPOSE_PROFILES=tunnel\n' "$token" >> "$DIR/.env"
	fi
	compose up -d

	url="$(setting APP_URL)"
	want="$(status)"
	while :; do
		got="$(curl -sS -m 10 "$url/api/setup/status" 2>/dev/null || true)"
		[ "$got" != "$want" ] || break
		tries=$((tries + 1))
		if [ "$tries" -ge 20 ]; then
			echo "The tunnel runs, but $url does not answer as this installation."
			echo "Check that its route points to http://mailflare:3000. With Cloudflare Access in front this is expected; check it in a browser."
			echo "Logs: cd \"$DIR\" && docker compose logs cloudflared"
			exit 1
		fi
		sleep 3
	done
	echo "$url is live and answers as \"$NAME\"."
}

# tar as root inside the image keeps the owner of each file; a plain copy does not, and
# Mailflare then cannot write to its own database.
volume_tar() { docker run --rm -i --user 0 --network none -v "${NAME}_mailflare-data:/data" --entrypoint tar "$(setting MAILFLARE_IMAGE)" -C /data "$@"; }

backup() {
	local target
	target="$ROOT/backups/$NAME-$(date +%Y%m%d-%H%M%S)"
	umask 077
	mkdir -p "$target"
	# SQLite must not be copied while it is being written to.
	compose stop mailflare
	if ! volume_tar -czf - . > "$target/data.tar.gz"; then
		compose start mailflare
		die "the copy failed; the installation runs again"
	fi
	compose start mailflare
	wait_ready
	cp "$DIR/.env" "$DIR/mailflare.env" "$DIR/docker-compose.yml" "$target/"
	echo "Saved $target. It holds mail and secrets unencrypted: keep it on an encrypted disk."
}

restore() {
	local archive="$1/data.tar.gz"
	[ -f "$archive" ] || die "there is no data.tar.gz in $1"
	gzip -t "$archive" || die "the archive is damaged; nothing was changed"
	echo "Saving the current data first."
	backup
	compose stop mailflare
	docker run --rm --user 0 --network none -v "${NAME}_mailflare-data:/data" --entrypoint find "$(setting MAILFLARE_IMAGE)" /data -mindepth 1 -delete
	volume_tar -xzpf - < "$archive"
	compose start mailflare
	wait_ready
	echo "Restored $1."
}

[ $# -ge 2 ] || usage
COMMAND="$1"
NAME="$2"
shift 2
case "$NAME" in [!a-z0-9]*|*[!a-z0-9-]*) die "the name may hold only a-z, 0-9 and -" ;; esac
[ "$NAME" != backups ] || die "pick another name"
DIR="$ROOT/$NAME"
docker info >/dev/null 2>&1 || die "Docker is not running"

case "$COMMAND" in
	create) [ $# -ge 1 ] || usage; create "$@" ;;
	start|publish|backup) open_instance; "$COMMAND" ;;
	restore) [ $# -ge 1 ] || usage; open_instance; restore "$1" ;;
	*) usage ;;
esac
