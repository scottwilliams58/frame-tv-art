#!/bin/bash
# This app lives in the project folder, three levels above this script.
APP_DIR="$(cd "$(dirname "$0")/../../.." && pwd)"
PORT=5001
LOG="$HOME/Library/Logs/frametv-art.log"

fail() {
    osascript -e 'on run argv' \
              -e 'display alert "Frame TV Art could not start" message (item 1 of argv)' \
              -e 'end run' "$1"
    exit 1
}

# If already running, just open the browser
if lsof -ti tcp:$PORT > /dev/null 2>&1; then
    open "http://localhost:$PORT"
    exit 0
fi

[ -f "$APP_DIR/app.py" ] || fail "Keep Frame TV Art.app inside the frame-tv-art project folder. To open it from elsewhere, drag it to the Dock or make an alias."

# Apps opened from Finder don't get the Terminal's PATH, so look for a Python
# that has this project's libraries.
PYTHON=""
for candidate in "$APP_DIR/venv/bin/python3" /opt/homebrew/bin/python3 /usr/local/bin/python3 \
                 /Library/Frameworks/Python.framework/Versions/Current/bin/python3 /usr/bin/python3; do
    if [ -x "$candidate" ] && "$candidate" -c 'import flask, PIL, samsungtvws' > /dev/null 2>&1; then
        PYTHON="$candidate"
        break
    fi
done
[ -n "$PYTHON" ] || fail "The Python libraries are missing. In Terminal, go to the project folder and run: python3 -m pip install -r requirements.txt"

# Start the server in the background
cd "$APP_DIR"
"$PYTHON" app.py >> "$LOG" 2>&1 &

# Wait up to 5 s for it to be ready
for i in 1 2 3 4 5 6 7 8 9 10; do
    sleep 0.5
    if lsof -ti tcp:$PORT > /dev/null 2>&1; then
        open "http://localhost:$PORT"
        exit 0
    fi
done

fail "The server did not start. Details are in $LOG"
