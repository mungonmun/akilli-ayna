#!/bin/bash
# Lenovo kullanici seviyesi temizlik (sudo gerekmez). Tekrar calistirmak zararsiz.
systemctl --user disable --now syncthing.service 2>/dev/null
for u in evolution-addressbook-factory evolution-calendar-factory evolution-source-registry; do
  systemctl --user stop "$u.service" 2>/dev/null
  systemctl --user mask "$u.service" >/dev/null 2>&1
done
mkdir -p ~/.config/autostart
for a in light-locker xscreensaver org.gnome.Evolution-alarm-notify warpinator-autostart sticky mintwelcome \
         onboard-autostart orca-autostart blueman print-applet geoclue-demo-agent mintreport nvidia-prime; do
  [ -f "/etc/xdg/autostart/$a.desktop" ] &&
    printf '[Desktop Entry]\nType=Application\nName=%s\nHidden=true\n' "$a" > ~/.config/autostart/"$a".desktop
done
# Calisanlari kapat (pgrep -x: tam surec adi, kendi betigimizi eslestirmez)
for p in light-locker mintreport-tray warpinator evolution-alarm-notify blueman-applet blueman-tray; do
  pgrep -x "$p" >/dev/null && pkill -x "$p"
done
pgrep -u "$USER" -f '^/usr/bin/python3 /usr/bin/mintreport-tray' >/dev/null && pkill -u "$USER" -f '^/usr/bin/python3 /usr/bin/mintreport-tray'
rm -rf ~/MagicMirror ~/mirror_backup_20261013_191713 ~/mm-install.log ~/mm-run.log
echo "autostart gizli: $(ls ~/.config/autostart | wc -l) dosya"
echo "syncthing: $(systemctl --user is-active syncthing)"
echo "evolution: $(systemctl --user is-active evolution-source-registry)"
ls -d ~/MagicMirror 2>/dev/null || echo "MagicMirror silindi"
