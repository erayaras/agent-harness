#!/bin/bash
# Bir repoda adıyla verilen dosya grubunu commit'ler: commit-grup.sh REPO "MESAJ" dosya...
# git-<repo> kilidini alır ve her çıkışta (kesinti ve öldürme dahil) bırakır; index boş değilse durur (başka işin stage'i);
# `git diff --cached --check` kırmızıysa commit'lemez.
# İmza satırı: COMMIT_IMZA (varsayılan yok). Push yapmaz.
# Yalnız TAMAMI bu işe ait dosyalar için: betik dosyayı bütün olarak stage eder, hunk ayırmaz. Başka oturumun satırı
# bulunabilecek paylaşılan dosyada (tasarım notu, runbook, package.json) önce elle `git add -p` + `git diff --cached` okunur
# ve commit elle atılır (common-rules.md → Foundation, drift ve yayın; "Commit öncesi stage edilen içerik okunur" paragrafı).
REPO=${1:?repo}; MSG=${2:?mesaj}; shift 2; [ $# -gt 0 ] || { echo "dosya listesi boş"; exit 2; }
PROJELER=${YAYIN_PROJELER:-$HOME/Projects}
BETIK=$(cd "$(dirname "$0")" && pwd)
L="$PROJELER/follow-ups/in-flight/locks/git-$REPO"
NPM_OWN=0; GIT_OWN=0
temizle() {
  [ "$GIT_OWN" != 1 ] || rmdir "$L"
  [ "$NPM_OWN" != 1 ] || rmdir "$PROJELER/follow-ups/in-flight/locks/npm-$REPO"
}
# The lock is this run's from here on; every exit, an interrupt or a kill included, releases it.
trap temizle EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
cd "$PROJELER/$REPO" || exit 2
if [ -n "${YAYIN_ID:-}" ] && [ -d expo ]; then
  # The pin plan cannot be superseded or its install changed during this short
  # commit. Queue admission is not needed for a Git-only operation.
  mkdir "$PROJELER/follow-ups/in-flight/locks/npm-$REPO" || { echo "npm kilidi dolu $REPO"; exit 3; }
  NPM_OWN=1
  python3 "$BETIK/yayin-plani.py" pin-guard --release "$YAYIN_ID" --app "$REPO" || exit $?
fi
mkdir "$L" || { echo "KILIT-DOLU $REPO"; exit 3; }; GIT_OWN=1
if [ -n "$(git diff --cached --name-only)" ]; then echo "INDEX BOS DEGIL $REPO"; exit 4; fi
git add -- "$@" || exit 5
git diff --cached --check || { echo "CHECK HATA (stage'de bırakıldı)"; exit 6; }
n=$(git diff --cached --name-only | wc -l | tr -d ' ')
if [ -n "$COMMIT_IMZA" ]; then git commit -q -m "$MSG" -m "$COMMIT_IMZA"; else git commit -q -m "$MSG"; fi; rc=$?
echo "$REPO $(git log --oneline -1 | cut -c1-95) [$n dosya] rc=$rc"; exit $rc
