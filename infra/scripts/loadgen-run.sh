#!/usr/bin/env bash
# DBS-166: chạy TRÊN máy tải (qua SSM Run Command), sau loadgen-bootstrap.sh. Lệnh con:
#
#   prepare                    tạo fixture một lần (seed qua API + nạp bù CHECKING lên 50 triệu bằng deposit API; BL-213:
#                              một DB, một đợt đo). Chỉ lệnh này tải token từ S3 (operator tạo được tiền) và xóa chúng ngay
#                              sau khi xong, cả trên máy lẫn trong bucket.
#   prepare-fan-in             (tài khoản nóng 0c) sau `prepare`: thêm quỹ, điểm cứu trợ và LOAD_FANIN_SENDERS người gửi
#                              (mặc định 200) vào fixture qua API. Token Cognito tạm của họ (loadgen-fanin-users.mjs create)
#                              tải từ s3://$BUCKET/$FANIN_TOKENS_S3_KEY rồi xóa ngay, cả trên máy lẫn trong bucket.
#   quiesce                    đợi hệ thống lặng: hai lần đếm bảng transfers cách nhau 30 giây phải bằng nhau (chạy trước
#                              `duplicate`, vì postflight của nó so delta chính xác toàn bảng)
#   self-sign                  (đo tải không Cognito, `LOAD_SELF_SIGNED=1`) tạo khóa RS256 trên máy này, đẩy khóa công khai
#                              lên s3://$JWKS_BUCKET/.well-known/jwks.json và ký token cho prepare-population/fan-in
#   self-sign-check            api có chấp nhận token tự ký không (chạy trước prepare-population)
#   self-sign-destroy          xóa khóa riêng và token tự ký (chạy cuối phiên)
#   run <kịch bản> [--smoke]   chạy `node load-tests/run.cjs` (luôn kèm checker bất biến DBS-69), rút gọn raw.json bằng
#                              aggregate-raw.cjs, nén raw, ghi exit.json và run.log cạnh kết quả, đẩy tất cả lên S3
#
# Cấu hình ở /opt/loadgen/run.env (người vận hành ghi: BUCKET, BASE_URL, DB_HOST, TOKENS_S3_KEY, tùy chọn API_URL_2). Mật khẩu
# DB lấy từ secret của role dbs_api bằng instance role, đi vào biến môi trường của tiến trình con, không vào argv hay log.
# `run` không dùng NODE_TLS_REJECT_UNAUTHORIZED: chỉ `prepare` (fetch qua ALB có chứng chỉ tự ký CN dbs-dev.local, BL-252)
# tắt kiểm chứng chỉ HTTP; TLS tới RDS luôn xác minh bằng CA bundle (pg đặt rejectUnauthorized tường minh).
set -euo pipefail

HOME_DIR=/opt/loadgen
export PATH="$HOME_DIR/node/bin:$HOME_DIR/k6:$PATH"
# shellcheck disable=SC1091
source "$HOME_DIR/run.env"
# LOAD_SELF_SIGNED=1 (run.env): không dùng Cognito, token do máy tải tự ký (xem `self-sign`); nếu không thì như trước.
SELF_SIGNED_DIR="$HOME_DIR/self-signed"

# Đặt biến $1 = đường dẫn tệp token cho prepare-*: tệp tự ký (tên $3) hoặc tệp tải từ s3://$BUCKET/$2.
fetch_tokens() {
  if [ "${LOAD_SELF_SIGNED:-0}" = 1 ]; then
    export "$1=$SELF_SIGNED_DIR/$3"
    [ -s "$SELF_SIGNED_DIR/$3" ] || { echo "chưa có token tự ký: chạy \`self-sign\` trước" >&2; exit 1; }
  else
    export "$1=$HOME_DIR/$3"
    aws s3 cp "s3://$BUCKET/$2" "$HOME_DIR/$3" --only-show-errors
    chmod 600 "$HOME_DIR/$3"
  fi
}
# Xóa tệp token khỏi máy và, nếu đến từ S3, khỏi bucket.
drop_tokens() {
  shred -u "$1" 2>/dev/null || rm -f "$1"
  [ "${LOAD_SELF_SIGNED:-0}" = 1 ] || aws s3 rm "s3://$BUCKET/$2" --only-show-errors
}

# Ba lệnh này không cần DB. `self-sign` và `self-sign-destroy` không cần cả ALB, nên chạy được ngay sau khi dựng stack
# loadgen: thử bucket khóa công khai TRƯỚC khi tốn tiền dựng RDS.
case "${1:-}" in
  self-sign)
    # Cặp khóa mới, khóa công khai lên bucket JWKS (stack loadgen, `self_signed_jwks = true`), rồi ký token cho dân số
    # và quỹ. Khóa riêng không rời máy này. Cần trong run.env: JWKS_BUCKET, LOAD_TOKEN_ISSUER, LOAD_TOKEN_CLIENT_ID.
    : "${JWKS_BUCKET:?}" "${LOAD_TOKEN_ISSUER:?}" "${LOAD_TOKEN_CLIENT_ID:?}"
    mkdir -p "$SELF_SIGNED_DIR" && chmod 700 "$SELF_SIGNED_DIR"
    cd "$HOME_DIR/src"
    export AUTH_KEY_DIR="$SELF_SIGNED_DIR/keys" LOAD_TOKEN_ISSUER LOAD_TOKEN_CLIENT_ID
    sign() { (cd backend && TS_NODE_TRANSPILE_ONLY=1 node -r ts-node/register -r tsconfig-paths/register ../load-tests/self-signed-tokens.cjs "$@"); }
    # Giữ khóa đã có: api đã tải khóa công khai cũ, đổi khóa giữa phiên làm token sau không xác minh được ngay.
    [ -s "$AUTH_KEY_DIR/private.pem" ] || sign keys
    aws s3 cp "$AUTH_KEY_DIR/jwks.json" "s3://$JWKS_BUCKET/.well-known/jwks.json" --content-type application/json --only-show-errors
    # Đúng đường api sẽ đi: HTTPS công khai, không dùng quyền IAM của máy.
    curl -fsS -m 10 "$LOAD_TOKEN_ISSUER/.well-known/jwks.json" | cmp - "$AUTH_KEY_DIR/jwks.json" ||
      { echo "không đọc được khóa công khai tại $LOAD_TOKEN_ISSUER/.well-known/jwks.json" >&2; exit 1; }
    LOAD_POP_CLEAN="${LOAD_POP_CLEAN:-8000}" LOAD_POP_AGENTS="${LOAD_POP_AGENTS:-200}" sign tokens "$SELF_SIGNED_DIR"
    exit 0
    ;;
  self-sign-check)
    : "${BASE_URL:?}"
    # Sau khi api của stack đo chạy, TRƯỚC khi chuẩn bị hàng nghìn khách: api có nhận token tự ký không. Chỉ đọc.
    for who in operator load-pop-merchant; do
      code="$(node -e 'const t=require(process.argv[1]);process.stdout.write("Authorization: Bearer "+(process.argv[2]==="operator"?t.operator:t.users[process.argv[2]]))' \
        "$SELF_SIGNED_DIR/pop-tokens.json" "$who" | curl -sk -m 10 -o /dev/null -w '%{http_code}' -H @- "$BASE_URL/v1/accounts")"
      echo "$who: HTTP $code"
      case "$code" in
        000 | 401 | 5??) echo "api không nhận token tự ký (xem COGNITO_ISSUER, COGNITO_CLIENT_ID, bucket JWKS)" >&2; exit 1 ;;
      esac
    done
    exit 0
    ;;
  self-sign-destroy)
    find "$SELF_SIGNED_DIR" -type f -exec shred -u {} + 2>/dev/null || true
    rm -rf "$SELF_SIGNED_DIR"
    echo "đã xóa khóa riêng và token tự ký"
    exit 0
    ;;
esac

: "${BUCKET:?}" "${BASE_URL:?}" "${DB_HOST:?}"
[ "${LOAD_SELF_SIGNED:-0}" = 1 ] || : "${TOKENS_S3_KEY:?}"

secret_json="$(aws secretsmanager get-secret-value --secret-id dbs/dev/db-readonly --region ap-southeast-2 --query SecretString --output text)"
db_user="$(printf '%s' "$secret_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).username))')"
db_pass="$(printf '%s' "$secret_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(encodeURIComponent(JSON.parse(s).password)))')"
unset secret_json
export DATABASE_URL="postgres://${db_user}:${db_pass}@${DB_HOST}:5432/dbs"
export DATABASE_SSL=true
export DATABASE_SSL_CA_PATH="$HOME_DIR/rds-ca.pem"
export NODE_ENV=staging
export LOAD_DEDICATED=1
export BASE_URL
export LOAD_FIXTURE="$HOME_DIR/results/fixture.json"
export K6_BIN="$HOME_DIR/k6/k6"
export K6_INSECURE_SKIP_TLS_VERIFY=true # ALB dev dùng chứng chỉ tự ký; chỉ k6 bỏ kiểm tra, ghi trong báo cáo
if [ -n "${API_URL_2:-}" ]; then export API_URL_2; fi

cd "$HOME_DIR/src"

case "${1:-}" in
  prepare)
    if [ -s "$LOAD_FIXTURE" ]; then
      aws s3 rm "s3://$BUCKET/$TOKENS_S3_KEY" --only-show-errors || true
      echo "fixture đã có: $LOAD_FIXTURE (BL-213: không seed lại trên DB đã đo)"
      exit 0
    fi
    export LOAD_TOKENS_FILE="$HOME_DIR/tokens.json"
    aws s3 cp "s3://$BUCKET/$TOKENS_S3_KEY" "$LOAD_TOKENS_FILE" --only-show-errors
    chmod 600 "$LOAD_TOKENS_FILE"
    status=0
    (cd backend && NODE_TLS_REJECT_UNAUTHORIZED=0 node -r ts-node/register -r tsconfig-paths/register ../load-tests/prepare.cjs) || status=$?
    shred -u "$LOAD_TOKENS_FILE" 2>/dev/null || rm -f "$LOAD_TOKENS_FILE"
    aws s3 rm "s3://$BUCKET/$TOKENS_S3_KEY" --only-show-errors
    echo "prepare exit=$status (token đã xóa khỏi máy và bucket)"
    exit "$status"
    ;;
  prepare-fan-in)
    [ "${LOAD_SELF_SIGNED:-0}" = 1 ] || : "${FANIN_TOKENS_S3_KEY:?}"
    [ -s "$LOAD_FIXTURE" ] || { echo "chạy prepare trước (fixture chưa có)" >&2; exit 2; }
    if grep -q '"fanIn"' "$LOAD_FIXTURE"; then
      [ "${LOAD_SELF_SIGNED:-0}" = 1 ] || aws s3 rm "s3://$BUCKET/$FANIN_TOKENS_S3_KEY" --only-show-errors || true
      echo "fixture đã có phần fan-in (BL-213: không seed lại trên DB đã đo)"
      exit 0
    fi
    fetch_tokens LOAD_FANIN_TOKENS_FILE "${FANIN_TOKENS_S3_KEY:-}" fanin-tokens.json
    status=0
    (cd backend && NODE_TLS_REJECT_UNAUTHORIZED=0 LOAD_FANIN_SENDERS="${LOAD_FANIN_SENDERS:-200}" \
      node -r ts-node/register -r tsconfig-paths/register ../load-tests/prepare-fan-in.cjs) || status=$?
    drop_tokens "$LOAD_FANIN_TOKENS_FILE" "${FANIN_TOKENS_S3_KEY:-}"
    echo "prepare-fan-in exit=$status (token đã xóa khỏi máy và bucket)"
    exit "$status"
    ;;
  prepare-population)
    [ "${LOAD_SELF_SIGNED:-0}" = 1 ] || : "${POP_TOKENS_S3_KEY:?}"
    # LOAD_POP_RESUME=1: nạp tiếp một lượt dở (sau lượt thử vài khách, hay đứt giữa chừng); chỉ trước `prepare-fan-in`.
    if [ "${LOAD_POP_RESUME:-0}" != 1 ] && [ -s "$LOAD_FIXTURE" ] && grep -q '"population"' "$LOAD_FIXTURE"; then
      [ "${LOAD_SELF_SIGNED:-0}" = 1 ] || aws s3 rm "s3://$BUCKET/$POP_TOKENS_S3_KEY" --only-show-errors || true
      echo "fixture đã có dân số v2 (BL-213: không seed lại trên DB đã đo)"
      exit 0
    fi
    fetch_tokens LOAD_POP_TOKENS_FILE "${POP_TOKENS_S3_KEY:-}" pop-tokens.json
    status=0
    (cd backend && NODE_TLS_REJECT_UNAUTHORIZED=0 \
      LOAD_POP_CLEAN="${LOAD_POP_CLEAN:-8000}" LOAD_POP_AGENTS="${LOAD_POP_AGENTS:-200}" \
      LOAD_POP_SEED="${LOAD_POP_SEED:-dbs-load-v2}" LOAD_POP_CONCURRENCY="${LOAD_POP_CONCURRENCY:-50}" \
      node -r ts-node/register -r tsconfig-paths/register ../load-tests/prepare-population.cjs) || status=$?
    drop_tokens "$LOAD_POP_TOKENS_FILE" "${POP_TOKENS_S3_KEY:-}"
    echo "prepare-population exit=$status (token đã xóa khỏi máy và bucket)"
    exit "$status"
    ;;
  quiesce)
    count() {
      (cd backend && node -e '
        const { Client } = require("pg");
        const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true, ca: require("fs").readFileSync(process.env.DATABASE_SSL_CA_PATH, "utf8") } });
        c.connect().then(() => c.query("SELECT count(*)::text AS n FROM transfers")).then((r) => { console.log(r.rows[0].n); return c.end(); }).catch((e) => { console.error(e.message); process.exit(2); });
      ')
    }
    a="$(count)"; sleep 30; b="$(count)"
    echo "transfers: $a -> $b"
    [ "$a" = "$b" ] || { echo "hệ thống chưa lặng (còn ghi vào transfers)" >&2; exit 1; }
    ;;
  run)
    scenario="${2:?kịch bản}"
    shift 2
    started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    # §9.2 điều kiện 6: ghi nhận instance id và vùng của máy tải trong VPC (IMDSv2) vào đầu log lượt đo.
    imds_tok="$(curl -fsS -m 2 -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null || true)"
    if [ -n "$imds_tok" ]; then
      loadgen_id="$(curl -fsS -m 2 -H "X-aws-ec2-metadata-token: $imds_tok" http://169.254.169.254/latest/meta-data/instance-id 2>/dev/null || echo unknown)"
      loadgen_az="$(curl -fsS -m 2 -H "X-aws-ec2-metadata-token: $imds_tok" http://169.254.169.254/latest/meta-data/placement/availability-zone 2>/dev/null || echo unknown)"
      echo "{\"loadgenInstanceId\":\"${loadgen_id}\",\"loadgenAz\":\"${loadgen_az}\",\"scenario\":\"${scenario}\",\"startedAt\":\"${started}\"}"
    fi
    log="$(mktemp)"
    set +e
    node load-tests/run.cjs "$scenario" "$@" 2>&1 | tee "$log"
    code=${PIPESTATUS[0]}
    set -e
    # Thư mục kết quả lấy từ dòng `results=` của run.cjs (không đoán theo thời gian: thư mục cũ của cùng bài sẽ bị ghi đè).
    latest="$(grep -o 'results=[^ ;]*' "$log" | tail -1 | cut -d= -f2- || true)"
    if [ -z "$latest" ] || [ ! -d "$latest" ]; then
      echo "run.cjs không tạo thư mục kết quả (lỗi cấu hình); exit=$code" >&2
      exit "${code:-1}"
    fi
    inv="$(grep -o 'invariantExit=[0-9]*' "$log" | tail -1 | cut -d= -f2 || true)"
    cp "$log" "$latest/run.log"
    # DBS-167: mốc sự cố và mẫu health do redis-fault.sh schedule ghi trong lúc chạy; chép cạnh kết quả rồi dọn để lượt sau không lẫn.
    for f in fault-events.jsonl health.jsonl; do
      if [ -s "$HOME_DIR/fault/$f" ]; then mv "$HOME_DIR/fault/$f" "$latest/$f"; fi
    done
    agg=0
    if [ -s "$latest/raw.json" ]; then
      node load-tests/aggregate-raw.cjs "$latest" || agg=$?
      sha256sum "$latest/raw.json" | cut -d' ' -f1 > "$latest/raw.json.sha256"
      stat -c %s "$latest/raw.json" > "$latest/raw.json.size"
      gzip -f "$latest/raw.json"
    fi
    # DBS-174: độ trễ giao dịch → quyết định và → cờ theo plateau và cho cả lượt, đo bằng SQL sau khi đợi worker xử lý nốt (tối đa
    # 120 giây); hot-account, duplicate, rate-limit không có plateau nên chỉ có cửa sổ cả lượt. Mã 1 là còn giao dịch chưa có quyết định (tồn đọng): ghi vào exit.json, không làm
    # đỏ lượt (phán quyết tải nằm ở runExit và aggregate.json), nhưng báo cáo phải nêu.
    flag=null # null = công cụ không chạy (thiếu aggregate.json); 0 = đo xong hoặc lượt rỗng; 1 = tồn đọng; 2 = không đo được
    if [ -s "$latest/aggregate.json" ]; then
      flag=0
      node load-tests/flag-latency.cjs "$latest" || flag=$?
    fi
    if [ -s "$latest/injected.jsonl" ] && [ -s "$latest/aggregate.json" ]; then
      node load-tests/eval-fraud.cjs "$latest" || true
    fi
    # DBS-167: FAULT_MODE=slow|down|none (và tùy chọn FAULT_NOISE=<ms> từ lượt đối chứng) thì tính thống kê theo cửa sổ ngay tại chỗ.
    if [ -n "${FAULT_MODE:-}" ] && [ -s "$latest/requests.csv.gz" ]; then
      node load-tests/window-stats.cjs "$latest" --mode "$FAULT_MODE" ${FAULT_NOISE:+--noise "$FAULT_NOISE"} || true
    fi
    # runExit giữ mã lỗi của k6 khi k6 đỏ; invariantExit là mã của checker (0 chỉ khi có báo cáo PASS). Cả hai là bằng chứng của BL-127.
    printf '{"scenario":"%s","startedAt":"%s","finishedAt":"%s","runExit":%s,"invariantExit":%s,"aggregateExit":%s,"flagLatencyExit":%s}\n' \
      "$scenario" "$started" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$code" "${inv:-null}" "$agg" "$flag" > "$latest/exit.json"
    cat "$latest/exit.json"
    # Luôn đẩy kết quả lên bucket, kể cả khi bước rút gọn lỗi (raw.json.gz vẫn nằm trong thư mục).
    aws s3 sync "$latest" "s3://$BUCKET/results/$(basename "$latest")" --only-show-errors
    echo "uploaded s3://$BUCKET/results/$(basename "$latest")"
    if [ "$code" -eq 0 ] && [ "$agg" -ne 0 ]; then code=$agg; fi
    exit "$code"
    ;;
  *)
    echo "Dùng: loadgen-run.sh prepare | self-sign | self-sign-check | self-sign-destroy | prepare-fan-in | prepare-population | quiesce | run <scenario> [--smoke]" >&2
    exit 2
    ;;
esac
