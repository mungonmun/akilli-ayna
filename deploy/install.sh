#!/bin/bash
# Akıllı Ayna kurulum scripti — Lenovo üzerinde aynayı çalıştıracak kullanıcıyla çalıştırın:
#   cd ~/deploy && bash install.sh
set -e

DIR="$(cd "$(dirname "$0")" && pwd)"

echo "== Akıllı Ayna kurulumu başlıyor =="

# 1) Node.js kontrolü (sunucu sıfır bağımlılık — sadece Node çekirdeği yeterli)
if ! command -v node >/dev/null 2>&1; then
    echo "HATA: node bulunamadı. Önce Node.js kurun." >&2
    exit 1
fi

# 2) Dashboard dosyaları
mkdir -p "$HOME/mirror"
mkdir -p "$HOME/mirror/photos"
for f in mirror-dashboard.html admin.html server.js config.json admin.webmanifest vendor/leaflet/leaflet.js; do
    if [ ! -f "$HOME/mirror/$f" ]; then
        echo "UYARI: ~/mirror/$f bulunamadı — mirror klasörünü kopyalamayı unutmayın."
    fi
done
if [ ! -f "$HOME/mirror/secrets.json" ]; then
    echo "UYARI: ~/mirror/secrets.json bulunamadı — sunucu ilk açılışta yönetici anahtarı üretir; TomTom/Gemini anahtarları eksik kalır."
fi
# eski live-server kurulumundan kalan symlink varsa temizle
[ -L "$HOME/mirror/index.html" ] && rm "$HOME/mirror/index.html"

# 3) Node.js sunucu systemd kullanıcı servisi
# loginctl enable-linger ÖNCE çalışmalı; aksi hâlde SSH oturumunda
# XDG_RUNTIME_DIR henüz yok ve systemctl --user "Failed to connect to bus" hatası verir.
echo "-- Linger etkinleştiriliyor (oturumdan bağımsız servis için)..."
sudo loginctl enable-linger "$USER"
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
echo "-- systemd servisi kuruluyor (mirror-server)..."
mkdir -p "$HOME/.config/systemd/user"
cp "$DIR/mirror-server.service" "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now mirror-server.service

# 4) Firefox kiosk autostart
echo "-- Kiosk autostart kuruluyor..."
cp "$DIR/start-kiosk.sh" "$HOME/mirror/"
chmod +x "$HOME/mirror/start-kiosk.sh"
ln -sf "$HOME/mirror/start-kiosk.sh" "$HOME/start-kiosk.sh"
mkdir -p "$HOME/.config/autostart"
cp "$DIR/mirror-kiosk.desktop" "$HOME/.config/autostart/"

# 4b) Kiosk bekçisi: Firefox çökerse veya güncellenirse 3 dakika içinde yeniden açar
cp "$DIR/kiosk-watchdog.sh" "$HOME/mirror/"
chmod +x "$HOME/mirror/kiosk-watchdog.sh"
( crontab -l 2>/dev/null | grep -v 'kiosk-watchdog.sh'; echo "*/3 * * * * $HOME/mirror/kiosk-watchdog.sh" ) | crontab -

# 5) Ekran zamanlaması mirror-server tarafından config.json üzerinden yönetilir.
# Eski kurulumun kendi eklediği kayıtları kaldır; zamanlama artık tek yerde uygulanır.
echo "-- Eski cron ekran zamanlama kayıtları temizleniyor..."
( crontab -l 2>/dev/null | grep -v '/usr/bin/xset dpms force off' | grep -v '/usr/bin/xset dpms force on' ) | crontab -

# 6) Ekran yönü start-kiosk.sh içinde (xrandr --rotate left) ayarlanır.
#    Eski kurulumlardan kalma rotate-screen.sh varsa kopyala; yoksa atla (set -e kurulumu yarıda kesmesin).
if [ -f "$DIR/rotate-screen.sh" ]; then
    cp "$DIR/rotate-screen.sh" "$HOME/mirror/"
    chmod +x "$HOME/mirror/rotate-screen.sh"
fi

echo ""
echo "== Kurulum tamamlandı =="
echo "Servis durumu : systemctl --user status mirror-server"
echo "Ayna          : http://localhost:3001"
echo "Admin panel   : http://$(hostname -I 2>/dev/null | awk '{print $1}'):3001/admin (Mac/telefondan)"
echo "Kiosk testi   : ~/mirror/start-kiosk.sh (veya yeniden başlatın)"
echo "Ekran yönü    : start-kiosk.sh içindeki xrandr --rotate satırından değiştirilir"
