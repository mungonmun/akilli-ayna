#!/bin/bash
# Kiosk ortam değişkenleri
export DISPLAY="${DISPLAY:-:0}"
export XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}"

# Dashboard sunucusu hazır olana kadar bekle
for i in $(seq 1 60); do
    if curl -s -o /dev/null http://localhost:3001; then
        break
    fi
    sleep 1
done

# Masaüstü bileşenlerinin yüklenmesi için kısa bekleme
sleep 2

# Ekran yönü (dikey montaj: sol), renk aralığı (Full 0-255), gama kalibrasyonu ve parlaklık
# Bağlı ilk ekran çıkışı (dahili panel öncelikli); bulunamazsa eDP-1
OUT=$(xrandr --query 2>/dev/null | awk '/ connected/{print $1}' | grep -E '^(eDP|LVDS)' | head -1)
[ -z "$OUT" ] && OUT=$(xrandr --query 2>/dev/null | awk '/ connected/{print $1; exit}')
OUT=${OUT:-eDP-1}
xrandr --output "$OUT" --rotate left --set "Broadcast RGB" "Full" --brightness 1.06 --gamma 0.90:0.90:0.90 2>/dev/null || true

# Ekran kararması/uyku/screensaver engelleme (kiosk sürekli açık kalmalı)
gsettings set org.gnome.desktop.session idle-delay 0 2>/dev/null || true
gsettings set org.gnome.desktop.screensaver idle-activation-enabled false 2>/dev/null || true
gsettings set org.gnome.desktop.screensaver lock-enabled false 2>/dev/null || true
xfconf-query -c xfce4-power-manager -p /xfce4-power-manager/presentation-mode -s true --create -t bool 2>/dev/null || true
xfconf-query -c xfce4-power-manager -p /xfce4-power-manager/dpms-enabled -s false 2>/dev/null || true
xfconf-query -c xfce4-power-manager -p /xfce4-power-manager/blank-on-ac -s 0 2>/dev/null || true
xfconf-query -c xfce4-power-manager -p /xfce4-power-manager/lock-screen-suspend-hibernate -s false 2>/dev/null || true
xset s off 2>/dev/null || true
xset s noblank 2>/dev/null || true
xset dpms 0 0 0 2>/dev/null || true

# Eski/çift çalışan tarayıcı süreçlerini temizle
killall -9 firefox firefox-bin crashhelper 2>/dev/null || true
sleep 1

# Harici Nvidia ekran kartını uyandırmayı engelle (Sadece entegre Intel GPU kullan, fanı sessiz tut)
export DRI_PRIME=0

# İzole ve hafif Kiosk profili ile tek oturum başlat
exec firefox --profile "$HOME/.kiosk-firefox" --no-remote --kiosk http://localhost:3001
