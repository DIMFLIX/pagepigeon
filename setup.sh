#!/bin/sh
set -eu

umask 077
base_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
secrets_dir="$base_dir/secrets"
env_file="$base_dir/.env"

restore_tty() {
  stty echo 2>/dev/null || true
}
trap restore_tty EXIT
trap 'exit 130' HUP INT TERM

if [ ! -t 0 ]; then
  printf '%s\n' 'Run this script interactively over SSH.' >&2
  exit 1
fi

printf 'Allowed Telegram IDs (comma-separated): '
IFS= read -r allowed_ids
allowed_ids=$(printf '%s' "$allowed_ids" | tr -d '[:space:]')
if ! printf '%s\n' "$allowed_ids" | grep -Eq '^[1-9][0-9]*(,[1-9][0-9]*)*$'; then
  printf '%s\n' 'Enter one or more positive numeric IDs separated by commas.' >&2
  exit 1
fi

printf 'Admin Telegram IDs (comma-separated, may be empty): '
IFS= read -r admin_ids
admin_ids=$(printf '%s' "$admin_ids" | tr -d '[:space:]')
if [ -n "$admin_ids" ] && ! printf '%s\n' "$admin_ids" | grep -Eq '^[1-9][0-9]*(,[1-9][0-9]*)*$'; then
  printf '%s\n' 'Enter positive numeric IDs separated by commas, or leave empty.' >&2
  exit 1
fi
old_ifs=$IFS
IFS=,
for admin_id in $admin_ids; do
  case ",$allowed_ids," in
    *",$admin_id,"*) ;;
    *) printf '%s\n' "Admin ID $admin_id is not present in the allowlist." >&2; exit 1 ;;
  esac
done
IFS=$old_ifs

printf 'Gmail sender address: '
IFS= read -r smtp_user
smtp_user=$(printf '%s' "$smtp_user" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')
case "$smtp_user" in
  *@gmail.com) ;;
  *) printf '%s\n' 'Expected a Gmail address ending in @gmail.com.' >&2; exit 1 ;;
esac

printf 'Telegram bot token (input hidden): '
stty -echo
IFS= read -r bot_token
stty echo
printf '\n'

printf 'Gmail app password (input hidden): '
stty -echo
IFS= read -r smtp_password
stty echo
printf '\n'
smtp_password=$(printf '%s' "$smtp_password" | tr -d '[:space:]')

if [ -z "$bot_token" ] || [ -z "$smtp_password" ]; then
  printf '%s\n' 'Token and app password must not be empty.' >&2
  exit 1
fi

mkdir -p "$secrets_dir" "$base_dir/data" "$base_dir/logs" "$base_dir/runtime/conversion"
chmod 700 "$secrets_dir" "$base_dir/data" "$base_dir/logs" "$base_dir/runtime" "$base_dir/runtime/conversion"
printf '%s' "$bot_token" > "$secrets_dir/telegram_token"
printf '%s' "$smtp_password" > "$secrets_dir/smtp_password"
: > "$secrets_dir/llm_api_key"
chmod 600 "$secrets_dir/telegram_token" "$secrets_dir/smtp_password" "$secrets_dir/llm_api_key"

cat > "$env_file" <<EOF
ALLOWED_IDS=$allowed_ids
ADMIN_IDS=$admin_ids
UNLIMITED_IDS=
SEARCH_MODE=deterministic
LLM_BASE=https://openrouter.ai/api/v1
LLM_MODEL=openai/gpt-4o-mini
FLIBUSTA_BASE=https://flibusta.is
FLIBUSTA_FALLBACK_BASE=
FLIBUSTA_PROXY=
ROYALLIB_BASE=https://royallib.com
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=$smtp_user
SMTP_FROM=$smtp_user
MAX_ATTACHMENT_BYTES=17825792
MAX_SOURCE_BYTES=33554432
CONVERTER_TIMEOUT_SECONDS=120
CONVERTER_QUEUE_SIZE=8
RATE_LIMIT_PER_MIN=20
LOG_TTL_DAYS=90
SEARCH_CACHE_TTL_SEC=21600
SEARCH_CACHE_MAX=2000
MAX_QUERY_LEN=100
DOWNLOAD_DAILY_LIMIT=0
SEARCH_DAILY_LIMIT=0
USAGE_LOG_ENABLED=false
EOF
chmod 600 "$env_file"

printf '%s\n' 'Configuration written. Secrets were not printed.'
printf '%s\n' 'Next: docker compose config --quiet && docker compose up -d --build'
