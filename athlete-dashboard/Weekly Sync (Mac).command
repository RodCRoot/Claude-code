#!/bin/sh
# Double-click on a Mac. The first run sets up the folder, later runs update the dashboard.
cd "$(dirname "$0")" || exit 1
command -v python3 >/dev/null || { echo "Python 3 is missing. Get it from python.org, then double-click this again."; read -r _; exit 1; }
[ -f "$HOME/.teamwork-env" ] && . "$HOME/.teamwork-env"
DATA="${TEAMWORK_DATA:-$HOME/teamwork-data}"
if [ ! -f "$DATA/athletes.csv" ]; then
  python3 sync/teamwork_sync.py --data "$DATA" --init && open "$DATA/inbox"
  echo; echo "Put your exports in the inbox folder that just opened. Then double-click this again."
else
  python3 sync/teamwork_sync.py --data "$DATA" --add-members --open
fi
echo; echo "Press Return to close."; read -r _
