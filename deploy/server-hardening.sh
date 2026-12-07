#!/bin/bash
# Lenovo sunucu sertlestirme (sudo ister). Calistir: sudo bash ~/nas/bin/server-hardening.sh
set -u
[ "$(id -u)" = "0" ] || { echo "sudo ile calistir: sudo bash $0"; exit 1; }

# 1) Grafana 2026-11-07'de kaldırıldı; yalnız tekrar kurulmuşsa temizle (betik tekrar çalıştırılabilir)
if dpkg -s grafana >/dev/null 2>&1; then
  echo "== 1) Grafana kaldiriliyor =="
  systemctl disable --now grafana-server 2>/dev/null
  apt-get purge -y grafana >/dev/null && echo "  grafana paketi kaldirildi"
  rm -f /etc/apt/sources.list.d/grafana*.list /etc/apt/sources.list.d/grafana*.sources
  rm -rf /var/lib/grafana /var/log/grafana /etc/grafana
fi

echo "== 2) Wi-Fi guc tasarrufu kapatiliyor =="
cat > /etc/NetworkManager/conf.d/default-wifi-powersave-on.conf <<'EOF'
[connection]
# 2 = kapali (sunucu icin kopmalari onler)
wifi.powersave = 2
EOF
for c in $(nmcli -t -f NAME,TYPE con show | awk -F: '$2=="802-11-wireless"{print $1}'); do
  nmcli con modify "$c" 802-11-wireless.powersave 2 && echo "  $c: powersave=2"
done

echo "== 3) Yedek araclari (rclone, sqlite3) kuruluyor =="
apt-get install -y rclone sqlite3 >/dev/null && echo "  rclone + sqlite3 kuruldu"

echo "== 4) Wi-Fi yeniden baglaniyor (SSH birkac saniye kopabilir) =="
ACTIVE=$(nmcli -t -f NAME,TYPE con show --active | awk -F: '$2=="802-11-wireless"{print $1; exit}')
[ -n "$ACTIVE" ] && nohup nmcli con up "$ACTIVE" >/dev/null 2>&1 &
echo "Bitti."
