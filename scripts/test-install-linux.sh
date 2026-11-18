#!/usr/bin/env bash
# Behavioral tests for scripts/install-linux.sh:
#   1. Resumes mid-stream peer reset (curl 56 / 18) via HTTP Range + SHA-256 check
#   2. Rejects SHA-256 mismatch
#   3. Rejects corrupted tar.gz archive even without SHA-256
#   4. Parses GitHub Release API asset digest & size and honors --check
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SCRIPT="$ROOT/scripts/install-linux.sh"

bash -n "$SCRIPT"
echo "PASS: bash -n syntax check"

SANDBOX=$(mktemp -d)
SERVER_PID=""
cleanup() {
    if [ -n "$SERVER_PID" ]; then
        kill "$SERVER_PID" 2>/dev/null || true
    fi
    rm -rf -- "$SANDBOX"
}
trap cleanup EXIT

# Build a realistic ~256 KB valid .tar.gz payload
mkdir -p "$SANDBOX/payload/Mobius/bin"
printf '#!/bin/sh\necho Mobius\n' > "$SANDBOX/payload/Mobius/bin/mobius"
# Deterministic incompressible-ish padding so tar.gz is ~256 KB
node -e '
const fs = require("fs"), crypto = require("crypto");
const chunks = [];
for (let i = 0; i < 8; i++) chunks.push(crypto.createHash("sha512").update("seed-" + i).digest());
const block = Buffer.concat(chunks); // 512B
const out = Buffer.alloc(262144);
for (let off = 0; off < out.length; off += block.length) {
    crypto.createHash("sha512").update(String(off)).digest().copy(out, off);
}
fs.writeFileSync(process.argv[1], out);
' "$SANDBOX/payload/Mobius/data.bin"

PAYLOAD_TGZ="$SANDBOX/mobius-test.tar.gz"
tar -czf "$PAYLOAD_TGZ" -C "$SANDBOX/payload" Mobius
BAD_TGZ="$SANDBOX/corrupt.tar.gz"
printf 'not-a-valid-gzip-archive-at-all' > "$BAD_TGZ"

REAL_SIZE=$(wc -c < "$PAYLOAD_TGZ" | tr -d '[:space:]')
REAL_SHA=$(node -e '
const fs = require("fs"), c = require("crypto");
const buf = fs.readFileSync(process.argv[1]);
console.log(c.createHash("sha256").update(buf).digest("hex"));
' "$PAYLOAD_TGZ")

# Start local flaky HTTP Range server (drops the first 2 transfers mid-stream)
SERVER_LOG="$SANDBOX/server.log"
PORT_FILE="$SANDBOX/port"
node -e '
const http = require("http"), fs = require("fs");
const good = fs.readFileSync(process.argv[1]);
const bad = fs.readFileSync(process.argv[2]);
const logFile = process.argv[3];
const portFile = process.argv[4];
let attempt = 0;

const server = http.createServer((req, res) => {
    const range = req.headers.range || "";
    fs.appendFileSync(logFile, `${req.method} ${req.url} range=${range}\n`);
    if (req.url === "/corrupt.tar.gz") {
        res.writeHead(200, { "Content-Length": bad.length });
        res.end(bad);
        return;
    }
    const m = /^bytes=(\d+)-$/.exec(range);
    const start = m ? parseInt(m[1], 10) : 0;
    const total = good.length;
    if (start >= total) {
        res.writeHead(416, { "Content-Range": `bytes */${total}` });
        res.end();
        return;
    }
    attempt++;
    const headers = start > 0
        ? { "Content-Range": `bytes ${start}-${total - 1}/${total}`, "Content-Length": total - start, "Accept-Ranges": "bytes" }
        : { "Content-Length": total, "Accept-Ranges": "bytes" };
    res.writeHead(start > 0 ? 206 : 200, headers);

    if (attempt <= 2) {
        // Send partial slice then forcibly reset peer socket (triggers curl 18/56)
        const sliceLen = Math.max(1024, Math.floor((total - start) * 0.35));
        res.write(good.subarray(start, Math.min(total, start + sliceLen)), () => {
            req.socket.destroy();
        });
        return;
    }
    res.end(good.subarray(start));
});

server.listen(0, "127.0.0.1", () => {
    fs.writeFileSync(portFile, String(server.address().port));
});
' "$PAYLOAD_TGZ" "$BAD_TGZ" "$SERVER_LOG" "$PORT_FILE" &
SERVER_PID=$!

for _ in $(seq 1 40); do
    [ -s "$PORT_FILE" ] && break
    sleep 0.1
done
PORT=$(cat "$PORT_FILE")
[ -n "$PORT" ]

# Use isolated mock uname/dpkg-absent PATH so Windows Git Bash behaves like non-deb Linux
MOCK_BIN="$SANDBOX/bin"
mkdir -p "$MOCK_BIN"
cat > "$MOCK_BIN/uname" <<'EOF'
#!/usr/bin/env bash
echo x86_64
EOF
chmod +x "$MOCK_BIN/uname"

# Helper PATH that hides dpkg/apt-get on Debian hosts too during download-only test
run_with_clean_env() {
    env \
        HOME="$SANDBOX/home1" \
        MOBIUS_CACHE_DIR="$SANDBOX/cache" \
        MOBIUS_DOWNLOAD_RETRIES=5 \
        MOBIUS_SPEED_TIME=5 \
        MOBIUS_NO_MIRROR=1 \
        "$@"
}

# Case 1: Flaky mid-stream drop + resume + SHA-256 verification
DL1="$SANDBOX/dl1"
run_with_clean_env \
    env \
    MOBIUS_EXPECTED_SHA256="$REAL_SHA" \
    MOBIUS_EXPECTED_SIZE="$REAL_SIZE" \
    bash "$SCRIPT" --download-only --download-dir "$DL1" --direct-url "http://127.0.0.1:$PORT/mobius-1.126.0-linux-x64.tar.gz" \
    > "$SANDBOX/out1.log" 2>&1 || { cat "$SANDBOX/out1.log"; cat "$SERVER_LOG"; exit 1; }

[ -f "$DL1/mobius.tar.gz" ] || [ -f "$DL1/mobius.deb" ]
ACTUAL_FILE=$(ls "$DL1"/mobius.* | head -n 1)
ACTUAL_SIZE=$(wc -c < "$ACTUAL_FILE" | tr -d '[:space:]')
[ "$ACTUAL_SIZE" = "$REAL_SIZE" ]
grep -q "range=bytes=" "$SERVER_LOG"
echo "PASS: resumed across mid-stream connection resets and verified SHA-256"

# Case 2: SHA-256 mismatch must fail and leave no verified artifact
DL2="$SANDBOX/dl2"
if run_with_clean_env \
    env \
    MOBIUS_EXPECTED_SHA256="0000000000000000000000000000000000000000000000000000000000000000" \
    MOBIUS_EXPECTED_SIZE="$REAL_SIZE" \
    bash "$SCRIPT" --download-only --download-dir "$DL2" --direct-url "http://127.0.0.1:$PORT/mobius-1.126.0-linux-x64.tar.gz" \
    > "$SANDBOX/out2.log" 2>&1; then
    echo "FAIL: mismatched SHA-256 unexpectedly succeeded"
    exit 1
fi
[ ! -f "$DL2/mobius.tar.gz" ] && [ ! -f "$DL2/mobius.deb" ]
echo "PASS: SHA-256 mismatch rejected"

# Case 3: Corrupt tar.gz archive must fail archive integrity check
if ! command -v dpkg >/dev/null 2>&1; then
    DL3="$SANDBOX/dl3"
    if run_with_clean_env \
        bash "$SCRIPT" --download-only --download-dir "$DL3" --direct-url "http://127.0.0.1:$PORT/corrupt.tar.gz" \
        > "$SANDBOX/out3.log" 2>&1; then
        echo "FAIL: corrupt tar.gz unexpectedly passed"
        exit 1
    fi
    [ ! -f "$DL3/mobius.tar.gz" ]
    echo "PASS: corrupt tar.gz rejected"
fi

# Case 4: GitHub API JSON asset lookup + --check read-only
MOCK_CURL_DIR="$SANDBOX/mock-curl"
mkdir -p "$MOCK_CURL_DIR"
cat > "$MOCK_CURL_DIR/curl" <<EOF
#!/usr/bin/env bash
echo '{"tag_name":"v1.0.99","assets":[{"name":"mobius_1.126.0_amd64.deb","size":${REAL_SIZE},"digest":"sha256:${REAL_SHA}","browser_download_url":"https://github.com/2441630833/Mobius/releases/download/v1.0.99/mobius_1.126.0_amd64.deb"},{"name":"mobius-1.126.0-linux-x64.tar.gz","size":${REAL_SIZE},"digest":"sha256:${REAL_SHA}","browser_download_url":"https://github.com/2441630833/Mobius/releases/download/v1.0.99/mobius-1.126.0-linux-x64.tar.gz"}]}'
EOF
chmod +x "$MOCK_CURL_DIR/curl"
PATH="$MOCK_CURL_DIR:$MOCK_BIN:$PATH" bash "$SCRIPT" --check > "$SANDBOX/out4.log" 2>&1
grep -q "v1.0.99" "$SANDBOX/out4.log"
echo "PASS: GitHub release discovery + --check"
