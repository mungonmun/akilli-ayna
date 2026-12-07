#!/bin/bash
# Kiosk saglik bekcisi (cron: */3 * * * * $HOME/mirror/kiosk-watchdog.sh)
# Kiosk firefox olmusse VEYA calisirken guncellenmisse (binary process'ten yeni) firefox'u yeniden
# baslatir. Gece ekran-kapatma zamanlamasina SAYGILI: off-penceredeyken ekrani uyandirmaz
# (yeniden baslatma sonrasi tekrar dpms force off yapar).
# NOT: start-kiosk.sh firefox'u "firefox --profile ... --no-remote --kiosk URL" diye baslatir;
# eski "firefox --kiosk" kalibi bunu hic eslestirmiyordu ve calisan kiosk her 3 dakikada
# oldurulup yeniden aciliyordu. Ana surec cmdline'inda "--kiosk" bulunan firefox'tur
# (icerik alt surecleri "-contentproc" ile baslar, --kiosk icermez).
export DISPLAY=:0 XAUTHORITY="$HOME/.Xauthority"

# Log dondurme: 512 KB'i gecerse son 2000 satir kalsin
WLOG="$HOME/mirror/watchdog.log"
if [ -f "$WLOG" ] && [ "$(stat -c %s "$WLOG" 2>/dev/null || echo 0)" -gt 524288 ]; then
  tail -n 2000 "$WLOG" > "$WLOG.tmp" && mv "$WLOG.tmp" "$WLOG"
fi

FF=$(pgrep -f "firefox.* --kiosk " | sort -n | head -1)
NEED=0
if [ -z "$FF" ]; then
  NEED=1
else
  PS=$(stat -c %Y "/proc/$FF" 2>/dev/null || echo 0)
  BM=$(stat -c %Y /usr/lib/firefox/firefox 2>/dev/null || echo 0)
  if [ "$BM" -gt "$PS" ]; then NEED=1; fi   # binary guncellendi, calisan eski
  # Donmus / beyaz sayfa: surec yasiyor ama sayfanin JS'i dakikalik kalp atisini gondermiyor.
  # Firefox 5 dk'dan eskiyse ve son atis 5 dk'dan eskiyse (ya da hic yoksa) yeniden baslat.
  # Sunucu cevap vermiyorsa karar verme (o durumda sorun sunucuda; systemd ilgilenir).
  AGE=$(( $(date +%s) - PS ))
  if [ "$NEED" != "1" ] && [ "$AGE" -gt 300 ]; then
    HB=$(curl -s -m 5 http://127.0.0.1:3001/api/health | python3 -c 'import sys,json
try:
    d=json.load(sys.stdin)
    if d.get("serverUptimeSec",0) < 300: print("")   # sunucu yeni basladi: sayfa henuz atis gondermemis olabilir
    else:
        v=d.get("heartbeatAgeSec"); print(-1 if v is None else v)
except Exception: print("")' 2>/dev/null)
    if [ -n "$HB" ] && { [ "$HB" = "-1" ] || [ "$HB" -gt 300 ]; }; then
      echo "$(date '+%F %T') watchdog: sayfa kalp atisi yok (yas=${HB}s) -> donmus sayilir" >> "$HOME/mirror/watchdog.log"
      NEED=1
    fi
  fi
fi

[ "$NEED" != "1" ] && exit 0

echo "$(date '+%F %T') watchdog: kiosk yeniden baslatiliyor (FF='$FF')" >> "$HOME/mirror/watchdog.log"
pkill -f "firefox.* --kiosk " 2>/dev/null
sleep 3
# Display pipeline'i sifirla (donma/siyah ekrani kurtarir). Parlaklik arka isikla (brightnessctl)
# ayarlandigi icin xrandr sunucunun kullandigi sabit degere (1.06) cekilir; gece kisicisi bozulmaz.
# DPMS'i KAPATMA (dpms 0 0 0 = etkin ama idle-blank yok) — gece zamanlamasi (force off) calismaya devam eder.
# Bağlı ilk ekran çıkışı (dahili panel öncelikli); bulunamazsa eDP-1
OUT=$(xrandr --query 2>/dev/null | awk '/ connected/{print $1}' | grep -E '^(eDP|LVDS)' | head -1)
[ -z "$OUT" ] && OUT=$(xrandr --query 2>/dev/null | awk '/ connected/{print $1; exit}')
OUT=${OUT:-eDP-1}
xrandr --output "$OUT" --auto --rotate left --gamma 0.90:0.90:0.90 --brightness 1.06 2>/dev/null
xset s off 2>/dev/null
xset dpms 0 0 0 2>/dev/null
setsid "$HOME/mirror/start-kiosk.sh" >/dev/null 2>&1 < /dev/null &

# Gece off-penceresindeysek ekrani tekrar kapat (uyandirma yapma).
INOFF=$(python3 - <<'PY' 2>/dev/null
import json, datetime, os
try:
    s = json.load(open(os.path.expanduser("~/mirror/config.json")))["settings"].get("screen", {})
except Exception:
    print("0"); raise SystemExit
if not s.get("scheduleEnabled"):
    print("0"); raise SystemExit
def m(t):
    h, mm = str(t).split(":"); return int(h)*60 + int(mm)
off = m(s.get("turnOffTime", "00:30")); on = m(s.get("turnOnTime", "09:00"))
now = datetime.datetime.now(); n = now.hour*60 + now.minute
inoff = (off <= n < on) if off < on else (n >= off or n < on)
print("1" if inoff else "0")
PY
)
if [ "$INOFF" = "1" ]; then
  sleep 5
  xset dpms force off 2>/dev/null
  echo "$(date '+%F %T') watchdog: gece penceresi -> ekran tekrar kapatildi" >> "$HOME/mirror/watchdog.log"
fi
