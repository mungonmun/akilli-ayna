#!/bin/bash
# Gecelik yedek (cron: 15 4 * * * $HOME/nas/bin/nightly-backup.sh)
# Uptime Kuma (ve kuruluysa Vaultwarden) veritabanlari (sqlite .backup ile tutarli kopya), ayna ayarlari,
# NAS belgeleri -> ~/nas/yedek/yedek-TARIH.tar.zst (son 7 gun) -> rclone ile sifreli buluta (son 30 gun).
set -uo pipefail
H="$HOME"
OUT=$H/nas/yedek
LOG=$OUT/yedek.log
REMOTE="yedek-sifreli:lenovo"     # rclone crypt remote (rclone config ile kurulur)
TS=$(date +%Y%m%d-%H%M)
STAGE=$(mktemp -d "$OUT/.stage-XXXX")
umask 077
log(){ echo "$(date '+%F %T') $*" >> "$LOG"; }
trap 'rm -rf "$STAGE"' EXIT
FAIL=0

mkdir -p "$STAGE"/{vaultwarden,uptime-kuma,mirror,nas}

# 1) SQLite veritabanlari: calisirken tutarli kopya
# Vaultwarden kaldirildi (2026-11-12); tekrar kurulursa otomatik yedeklenir
if [ -f "$H/nas/vaultwarden/data/db.sqlite3" ]; then
  sqlite3 "$H/nas/vaultwarden/data/db.sqlite3" ".backup '$STAGE/vaultwarden/db.sqlite3'" || { log "HATA vaultwarden db"; FAIL=1; }
fi
sqlite3 "$H/nas/uptime-kuma/data/kuma.db"    ".backup '$STAGE/uptime-kuma/kuma.db'"    || { log "HATA kuma db"; FAIL=1; }
# Vaultwarden anahtar + ekler (yalnız kuruluysa)
if [ -d "$H/nas/vaultwarden/data" ]; then
  cp -a "$H/nas/vaultwarden/data/rsa_key"* "$STAGE/vaultwarden/" 2>/dev/null
  for d in attachments sends config.json; do
    [ -e "$H/nas/vaultwarden/data/$d" ] && cp -a "$H/nas/vaultwarden/data/$d" "$STAGE/vaultwarden/"
  done
fi

# 2) Ayna: ayarlar, gizli anahtarlar, fotograflar
cp -a "$H/mirror/config.json" "$H/mirror/secrets.json" "$STAGE/mirror/" 2>/dev/null || { log "HATA mirror config"; FAIL=1; }
# Önbellek klasörleri (art_cache, gphoto_cache) internetten yeniden indirilebilir: yedeğe girmez
if [ -d "$H/mirror/photos" ]; then
  tar -C "$H/mirror" --exclude='photos/art_cache' --exclude='photos/gphoto_cache' -cf - photos \
    | tar -C "$STAGE/mirror" -xf - || { log "HATA mirror photos"; FAIL=1; }
fi
# Ayar geçmişi (admin "geri al" için tutulan son sürümler)
[ -d "$H/mirror/config-history" ] && cp -a "$H/mirror/config-history" "$STAGE/mirror/"

# 3) NAS: compose, betikler, belgeler, fotograflar
cp -a "$H/nas/docker-compose.yml" "$H/nas/bin" "$H/nas/belgeler" "$H/nas/fotograflar" "$STAGE/nas/" 2>/dev/null
crontab -l > "$STAGE/nas/crontab.txt" 2>/dev/null

ARCH="$OUT/yedek-$TS.tar.zst"
tar -C "$STAGE" -cf - . | zstd -q -T0 -10 -o "$ARCH" || { log "HATA arsiv"; FAIL=1; }
chmod 600 "$ARCH" 2>/dev/null

# Yerel: son 7 arsiv
ls -1t "$OUT"/yedek-*.tar.zst 2>/dev/null | tail -n +8 | xargs -r rm -f

# Bulut (rclone remote kuruluysa)
if command -v rclone >/dev/null && rclone listremotes 2>/dev/null | grep -q '^yedek-sifreli:$'; then
  if rclone copy "$ARCH" "$REMOTE/" --retries 5 --low-level-retries 10 >> "$LOG" 2>&1; then
    rclone delete "$REMOTE/" --min-age 30d >> "$LOG" 2>&1
    log "OK bulut: $(basename "$ARCH")"
  else
    log "HATA bulut yukleme"; FAIL=1
  fi
else
  log "UYARI bulut remote yok (yedek-sifreli) - sadece yerel yedek"
fi

[ "$FAIL" = 0 ] && log "OK $(basename "$ARCH") $(du -h "$ARCH" | cut -f1)"
exit $FAIL
