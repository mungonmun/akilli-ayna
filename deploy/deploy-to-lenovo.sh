#!/bin/bash
# Mac üzerinden Lenovo Akıllı Ayna cihazına tüm güncel dosyaları senkronize eder
#   bash deploy/deploy-to-lenovo.sh        (HOST=akilli-ayna veya HOST=192.168.1.x ile adres zorlanabilir)
set -e

# Script nereden çağrılırsa çağrılsın (admin "Aynaya Gönder" sunucunun çalışma dizininden çağırır)
# göreli yollar proje köküne göre çözülsün
cd "$(dirname "$0")/.."

# Cihazdaki kullanıcı adı: MIRROR_USER veya git'e girmeyen deploy/user.local dosyası.
USER="${MIRROR_USER:-$(cat deploy/user.local 2>/dev/null)}"
[ -z "$USER" ] && { echo "Cihaz kullanıcı adı yok: deploy/user.local dosyasına yazın veya MIRROR_USER=... verin."; exit 1; }

# Adres: önce Tailscale (sabit; DHCP ile değişmez), sonra ev ağı. HOST verilmişse o kullanılır.
if [ -z "$HOST" ]; then
    # Ek adayları (Tailscale/ev ağı IP'leri) git'e girmeyen deploy/hosts.local dosyasına yaz.
    CANDIDATES="${MIRROR_HOSTS:-akilli-ayna $(cat deploy/hosts.local 2>/dev/null)}"
    for cand in $CANDIDATES; do
        if ssh -o BatchMode=yes -o ConnectTimeout=3 "$USER@$cand" true 2>/dev/null; then
            HOST="$cand"; break
        fi
    done
    [ -z "$HOST" ] && { echo "Lenovo'ya ulaşılamadı (Tailscale/LAN). HOST=... ile adres verin."; exit 1; }
fi
REMOTE_DIR="/home/$USER/mirror"

echo "== Lenovo Akıllı Ayna Canlı Dağıtımı ($HOST) =="

# 1. Dosyaları kopyala
echo "-> Dosyalar kopyalanıyor..."
ssh "$USER@$HOST" "mkdir -p '$REMOTE_DIR/photos'"
# Canlı config'i koru: Remote'ta config.json zaten varsa yerel eski dosya ile ezme
ssh "$USER@$HOST" "[ -f '$REMOTE_DIR/config.json' ]" || scp mirror/config.json "$USER@$HOST:$REMOTE_DIR/"
scp mirror/mirror-dashboard.html mirror/admin.html mirror/server.js "$USER@$HOST:$REMOTE_DIR/"
# Yerel kütüphaneler ve yazı tipleri (Leaflet, QR, ikonlar, fontlar) + PWA dosyaları
if command -v rsync >/dev/null && ssh "$USER@$HOST" "command -v rsync" >/dev/null 2>&1; then
    rsync -a --delete mirror/vendor/ "$USER@$HOST:$REMOTE_DIR/vendor/"
else
    ssh "$USER@$HOST" "rm -rf '$REMOTE_DIR/vendor'"
    scp -rq mirror/vendor "$USER@$HOST:$REMOTE_DIR/"
fi
scp -q mirror/admin.webmanifest "$USER@$HOST:$REMOTE_DIR/"

# secrets.json: cihazda admin'den kaydedilen anahtarları (ajanda ICS, eczane vb.) EZME.
# Yerel dosyadaki yalnız cihazda OLMAYAN anahtarlar eklenir.
scp mirror/secrets.json "$USER@$HOST:$REMOTE_DIR/secrets.incoming.json"
ssh "$USER@$HOST" "cd '$REMOTE_DIR' && node -e '
const fs = require(\"fs\");
const inc = JSON.parse(fs.readFileSync(\"secrets.incoming.json\", \"utf8\"));
let cur = {};
try { cur = JSON.parse(fs.readFileSync(\"secrets.json\", \"utf8\")); } catch {}
const merged = { ...inc, ...cur };
fs.writeFileSync(\"secrets.json.tmp\", JSON.stringify(merged, null, 2), { mode: 0o600 });
fs.renameSync(\"secrets.json.tmp\", \"secrets.json\");
fs.chmodSync(\"secrets.json\", 0o600);
fs.unlinkSync(\"secrets.incoming.json\");
'"

ssh "$USER@$HOST" "cat > $REMOTE_DIR/start-kiosk.sh" < deploy/start-kiosk.sh
ssh "$USER@$HOST" "cp $REMOTE_DIR/start-kiosk.sh /home/$USER/start-kiosk.sh && chmod +x $REMOTE_DIR/start-kiosk.sh /home/$USER/start-kiosk.sh"
# Kiosk bekçisi (cron her 3 dk çalıştırır): önce geçici dosyaya yaz, sonra tek adımda değiştir
# (cron tam kopyalama anında yarım dosyayı çalıştırmasın)
ssh "$USER@$HOST" "cat > $REMOTE_DIR/kiosk-watchdog.sh.tmp && chmod +x $REMOTE_DIR/kiosk-watchdog.sh.tmp && mv $REMOTE_DIR/kiosk-watchdog.sh.tmp $REMOTE_DIR/kiosk-watchdog.sh" < deploy/kiosk-watchdog.sh

# Servis dosyası (bellek sınırı, NoNewPrivileges): değiştiyse kur ve systemd'yi yeniden yükle
ssh "$USER@$HOST" "mkdir -p ~/.config/systemd/user && cat > ~/.config/systemd/user/mirror-server.service.new && if ! cmp -s ~/.config/systemd/user/mirror-server.service.new ~/.config/systemd/user/mirror-server.service; then mv ~/.config/systemd/user/mirror-server.service.new ~/.config/systemd/user/mirror-server.service && systemctl --user daemon-reload && echo '   servis dosyası güncellendi'; else rm ~/.config/systemd/user/mirror-server.service.new; fi" < deploy/mirror-server.service
# Gecelik yedek betiği (cron ~/nas/bin altından çalıştırır)
ssh "$USER@$HOST" "[ -d ~/nas/bin ] && cat > ~/nas/bin/nightly-backup.sh.tmp && chmod +x ~/nas/bin/nightly-backup.sh.tmp && mv ~/nas/bin/nightly-backup.sh.tmp ~/nas/bin/nightly-backup.sh || true" < deploy/nightly-backup.sh

# 2. Servisi yeniden başlat, ekranı uyandır ve tarayıcıyı yenile
#    (yönetici anahtarı cihazdaki secrets.json'dan okunur — scriptte şifre tutulmaz)
echo "-> mirror-server servisi yeniden başlatılıyor..."
ssh "$USER@$HOST" "DISPLAY=:0 xset dpms force on 2>/dev/null || true; systemctl --user restart mirror-server.service && sleep 2 && TOKEN=\$(cd '$REMOTE_DIR' && node -p \"require('./secrets.json').admin_token\") && curl -s -X POST -H \"Authorization: Bearer \$TOKEN\" http://localhost:3001/api/system/reload || true"

echo ""
echo "== Dağıtım başarıyla tamamlandı! =="
