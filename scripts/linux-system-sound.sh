#!/usr/bin/env bash
# Wave Music: make "everything this Linux computer plays" (VLC, Spotify app,
# games...) selectable as an input in Chrome, so the host page can send it.
#
# Chrome on Linux only shares sound from Chrome tabs, and it hides the
# "Monitor of ..." devices. This creates a virtual input, "Wave - system
# sound", that follows whatever output you use (speakers, headphones,
# Bluetooth). In Wave: Source -> "App / system sound" -> "Wave - system sound".
#
#   ./scripts/linux-system-sound.sh            run now (keep the terminal open; Ctrl+C removes it)
#   ./scripts/linux-system-sound.sh --install  start it automatically at every login
#   ./scripts/linux-system-sound.sh --remove   undo --install
set -euo pipefail

NAME="wave_system_sound"
DESC="Wave - system sound"
UNIT="$HOME/.config/systemd/user/wave-system-sound.service"

case "${1:-}" in
  --install)
    command -v pw-loopback >/dev/null || { echo "pw-loopback not found (needs PipeWire). Run without --install for PulseAudio."; exit 1; }
    mkdir -p "$(dirname "$UNIT")"
    cat > "$UNIT" <<UNITEOF
[Unit]
Description=Wave Music system sound input
After=pipewire.service pipewire-pulse.service
[Service]
ExecStart=$(command -v pw-loopback) -n wave-capture --capture-props='stream.capture.sink=true node.passive=true' --playback-props='media.class=Audio/Source node.name=$NAME node.description="$DESC"'
Restart=on-failure
[Install]
WantedBy=default.target
UNITEOF
    systemctl --user daemon-reload
    systemctl --user enable --now wave-system-sound.service
    echo "Installed. \"$DESC\" is now available in Chrome, also after a reboot."
    exit 0 ;;
  --remove)
    systemctl --user disable --now wave-system-sound.service 2>/dev/null || true
    rm -f "$UNIT"
    systemctl --user daemon-reload
    echo "Removed."
    exit 0 ;;
esac

if command -v pw-loopback >/dev/null; then
  echo "\"$DESC\" is available in Chrome while this runs. Press Ctrl+C to remove it."
  exec pw-loopback -n wave-capture \
    --capture-props='stream.capture.sink=true node.passive=true' \
    --playback-props="media.class=Audio/Source node.name=$NAME node.description=\"$DESC\""
elif command -v pactl >/dev/null; then
  id=$(pactl load-module module-remap-source master=@DEFAULT_MONITOR@ source_name=$NAME "source_properties=device.description='$DESC'")
  trap 'pactl unload-module "$id"; echo; echo Removed.' EXIT
  echo "\"$DESC\" is available in Chrome while this runs. Press Ctrl+C to remove it."
  while sleep 3600; do :; done
else
  echo "Neither PipeWire (pw-loopback) nor PulseAudio (pactl) found."
  exit 1
fi
