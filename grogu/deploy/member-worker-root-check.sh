#!/bin/sh

case "$1" in prereqs) exit 0 ;; esac

result=8
if [ "${ROOT:-}" = /dev/vda ]; then
    /usr/sbin/grogu-e2fsck -f -p "$ROOT" </dev/null >/dev/null 2>&1
    result=$?
fi
case "$result" in
    0) printf '\nGROGU_ROOT_CHECK:CLEAN\n' >/dev/console; exit 0 ;;
    1) printf '\nGROGU_ROOT_CHECK:REPAIRED\n' >/dev/console; exit 0 ;;
esac
if [ "$((result & 4))" -ne 0 ]; then
    printf '\nGROGU_ROOT_CHECK:ERROR_FS\n' >/dev/console
else
    printf '\nGROGU_ROOT_CHECK:CHECK_FAILED\n' >/dev/console
fi
while :; do sleep 1; done
