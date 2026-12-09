#!/bin/sh

case "$1" in prereqs) exit 0 ;; esac

result=8
if [ "${ROOT:-}" = /dev/vda ]; then
    umask 077
    if scratch=$(mktemp -d /run/grogu-root-check.XXXXXX); then
        # Preserve the exit code while reducing both streams to a bounded, path-free receipt.
        (LC_ALL=C /usr/sbin/grogu-e2fsck -f -p "$ROOT" </dev/null 2>&1
         printf '%s\n' "$?" >"$scratch/exit") |
        {
        LC_ALL=C awk '
            {
                line = tolower($0)
                if (line ~ /recovering journal/) journal = 1
                if (line ~ /unexpected inconsistency/) inconsistent = 1
                while (match(line, /inode [0-9]+/)) {
                    inode = substr(line, RSTART + 6, RLENGTH - 6)
                    line = substr(line, RSTART + RLENGTH)
                    if (length(inode) <= 10 && inode != "0" && !seen[inode]) {
                        if (count == 24) { truncated = 1; break }
                        seen[inode] = 1
                        count++
                        printf "\nGROGU_FSCK_INODE:%s\n", inode
                    }
                }
            }
            END {
                if (journal) print "\nGROGU_FSCK_DETAIL:journal-replay"
                if (inconsistent) print "\nGROGU_FSCK_DETAIL:manual-check-required"
                if (truncated) print "\nGROGU_FSCK_DETAIL:inode-list-truncated"
            }' >"$scratch/report"
        # Keep draining if the parser fails so it cannot interrupt the checker.
        cat >/dev/null
        }
        if IFS= read -r status <"$scratch/exit"; then
            case "$status" in ''|*[!0-9]*) ;; *) result=$status ;; esac
        fi
        cat "$scratch/report" >/dev/console
        rm -f "$scratch/exit" "$scratch/report"
        rmdir "$scratch"
    else
        LC_ALL=C /usr/sbin/grogu-e2fsck -f -p "$ROOT" </dev/null >/dev/null 2>&1
        result=$?
    fi
fi
printf '\nGROGU_FSCK_EXIT:%s\n' "$result" >/dev/console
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
