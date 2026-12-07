#!/bin/bash
# Sifreli Google Drive yedegi kurulumu. Mac'ten calistir:
#   ssh -t -L 53682:127.0.0.1:53682 <user>@akilli-ayna 'bash ~/nas/bin/setup-drive-backup.sh'
set -u
if ! rclone listremotes | grep -q '^gdrive:$'; then
  echo "== Google Drive girisi =="
  echo "Asagida cikan http://127.0.0.1:53682/... baglantisini Mac tarayicisinda ac ve Google ile giris yap."
  rclone config create gdrive drive scope=drive.file || { echo "Drive baglanamadi"; exit 1; }
fi

if ! rclone listremotes | grep -q '^yedek-sifreli:$'; then
  echo
  echo "== Yedek sifresi =="
  echo "Yedekler bu sifreyle sifrelenir. Unutursan yedek ACILAMAZ."
  echo "Vaultwarden DISINDA bir yere (kagida) yaz."
  while true; do
    read -rsp "Sifre (en az 12 karakter): " P1; echo
    read -rsp "Tekrar: " P2; echo
    [ "$P1" = "$P2" ] && [ ${#P1} -ge 12 ] && break
    echo "Eslesmedi veya cok kisa, tekrar dene."
  done
  rclone config create yedek-sifreli crypt remote=gdrive:akilli-ayna-yedek password="$P1" --obscure >/dev/null \
    || { echo "Sifreli remote olusturulamadi"; exit 1; }
  unset P1 P2
fi

echo
echo "== Deneme yedegi yukleniyor =="
~/nas/bin/nightly-backup.sh && tail -2 ~/nas/yedek/yedek.log
rclone ls yedek-sifreli:lenovo
