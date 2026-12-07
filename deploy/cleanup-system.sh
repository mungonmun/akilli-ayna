#!/bin/bash
# Lenovo sistem servisi temizligi (sudo ister): sudo bash ~/nas/bin/cleanup-system.sh
# Servisler silinmez, durdurulup maskelenir. Geri almak icin:
#   sudo systemctl unmask <servis> && sudo systemctl enable --now <servis>
# AnyDesk, Samba (Depo + TimeMachine), AdGuard, Docker, Tailscale, SSH DOKUNULMAZ.
[ "$(id -u)" = "0" ] || { echo "sudo ile calistir: sudo bash $0"; exit 1; }

UNITS="cups.service cups.socket cups.path cups-browsed.service
bluetooth.service ModemManager.service openvpn.service samba-ad-dc.service kerneloops.service"

for u in $UNITS; do
  if systemctl list-unit-files "$u" --no-legend 2>/dev/null | grep -q .; then
    systemctl disable --now "$u" >/dev/null 2>&1
    systemctl mask "$u" >/dev/null 2>&1
    printf '  %-24s %s\n' "$u" "$(systemctl is-active "$u")"
  fi
done
echo
echo "Hala dinleyen portlar:"
ss -ltnp | awk 'NR>1{print "  "$4}' | sort -u | tr '\n' ' '
echo
echo "Bitti."
