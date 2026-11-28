#!/bin/sh
# Run a command (the desktop app) in a loopback-only sandbox with the Zerobounds mock,
# a recording proxy and a packet capture, so a run proves which connections it made.
#
#   ZB_SANDBOX_UID=$(id -u) ZB_SANDBOX_GID=$(id -g) unshare -rnm tools/zerobounds-mock/desktop-sandbox.sh <out-dir> <command> [args...]
#
# Inside the new network namespace only `lo` reaches anything. A dummy interface carries
# the default route so every attempt to leave the machine is put on the wire and captured
# (then dropped); DNS is forced onto 127.0.0.53:53 on `lo` (the host resolver's Unix socket
# is hidden), so lookups are captured too. Chromium and Node are pointed at the recording
# proxy, which forwards only loopback targets and logs every request.
#
# Exposed to the command: DISPLAY (Xvfb), ZEROBOUNDS_BASE_URL (the mock), ZB_SANDBOX_PROXY,
# PATH with a fake xdg-open that approves sign-ins on the mock, HTTP(S)_PROXY + NODE_USE_ENV_PROXY.
# Results in <out-dir>: capture.pcap, outbound.txt (non-loopback packets and DNS), proxy.jsonl,
# mock-requests.json, mock.log, xvfb.log.
set -eu
out=$(realpath -m "$1"); shift
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
mkdir -p "$out" "$out/bin" "$out/runtime"
rm -f "$out/capture.pcap" "$out/proxy.jsonl" "$out/outbound.txt" "$out/browser.log"
: >"$out/proxy.jsonl"

ip link set lo up
ip link add zbwire type dummy
ip addr add 10.99.0.1/24 dev zbwire
ip -6 addr add fd99::1/64 dev zbwire 2>/dev/null || true
ip link set zbwire addrgenmode none 2>/dev/null || true
ip link set zbwire up
ip route add default dev zbwire
ip -6 route add default dev zbwire 2>/dev/null || true
# Hide systemd-resolved's Unix socket (and nscd/avahi) so name lookups go over the wire.
for dir in /run/systemd/resolve /var/run/nscd /run/avahi-daemon; do
  [ -d "$dir" ] && mount -t tmpfs tmpfs "$dir"
done

tcpdump -Z root -U -i any -n -w "$out/capture.pcap" \
  'port 53 or not ((src net 127.0.0.0/8 and dst net 127.0.0.0/8) or (src host ::1 and dst host ::1))' 2>"$out/tcpdump.log" &
dump=$!
node "$here/server.mjs" --port "${ZB_MOCK_PORT:-4319}" --key "${ZB_MOCK_KEY:-zbt_mock_key}" >"$out/mock.log" 2>&1 &
mock=$!
node "$here/recording-proxy.mjs" --port 8899 --log "$out/proxy.jsonl" >"$out/proxy.log" 2>&1 &
proxy=$!
Xvfb :99 -screen 0 1440x900x24 -nolisten tcp >"$out/xvfb.log" 2>&1 &
xvfb=$!
cat >"$out/bin/xdg-open" <<EOF
#!/bin/sh
echo "xdg-open \$1" >>"$out/browser.log"
ZB_FAKE_BROWSER_LOG="$out/browser.log" exec node "$here/fake-browser.mjs" "\$1"
EOF
chmod +x "$out/bin/xdg-open"
sleep 1.5

export DISPLAY=:99
export XDG_RUNTIME_DIR="$out/runtime"
unset DBUS_SESSION_BUS_ADDRESS WAYLAND_DISPLAY XDG_SESSION_TYPE
export ELECTRON_OZONE_PLATFORM_HINT=x11
export ZEROBOUNDS_BASE_URL="http://127.0.0.1:${ZB_MOCK_PORT:-4319}/api/v1"
export ZB_SANDBOX_PROXY=http://127.0.0.1:8899
export HTTP_PROXY=$ZB_SANDBOX_PROXY HTTPS_PROXY=$ZB_SANDBOX_PROXY http_proxy=$ZB_SANDBOX_PROXY https_proxy=$ZB_SANDBOX_PROXY
export NO_PROXY= no_proxy= NODE_USE_ENV_PROXY=1
export PATH="$out/bin:$PATH"
status=0
# Run the command as the ordinary user again (a nested user namespace maps root back to the
# caller's ids), so Chromium keeps its own sandbox instead of refusing to run as root.
unshare --user --map-user="${ZB_SANDBOX_UID:-1000}" --map-group="${ZB_SANDBOX_GID:-1000}" -- "$@" || status=$?

curl -s --noproxy '*' "http://127.0.0.1:${ZB_MOCK_PORT:-4319}/__mock/requests" >"$out/mock-requests.json" || true
kill $xvfb $proxy $mock 2>/dev/null || true
sleep 1
kill -INT $dump 2>/dev/null || true
wait $dump 2>/dev/null || true
tcpdump -Z root -n -r "$out/capture.pcap" >"$out/outbound.txt" 2>/dev/null || true
echo "sandbox: command exited $status; $(wc -l <"$out/outbound.txt") captured outbound/DNS packets; $(wc -l <"$out/proxy.jsonl" 2>/dev/null || echo 0) proxied requests"
exit $status
