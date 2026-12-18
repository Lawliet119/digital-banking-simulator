#!/usr/bin/env bash
# ADR-25: in SQL ghi `users` và `staff_directory` cho bốn tài khoản demo đã có trên Cognito (seed-cognito.sh):
# operator và operator2 (loại maker), auditor, admin. Bảng `staff_directory` là nơi API biết ai là maker hay checker; tài khoản
# tạo trực tiếp trên Cognito chưa có dòng ở đó nên chưa start được "Nạp tiền tại quầy" (STAFF_NOT_REGISTERED).
#
# Script chỉ ĐỌC Cognito (admin-get-user, để biết `sub`) và in SQL ra stdout; không ghi AWS, không chạm mật khẩu,
# không mở kết nối database. Chạy SQL bằng psql từ nơi có quyền ghi (migrator) trên DB dev:
#   COGNITO_USER_POOL_ID=<id> AWS_PROFILE=dbs-admin bash infra/scripts/seed-staff-directory.sh | psql "$DATABASE_URL"
# Chạy lại an toàn (ON CONFLICT DO NOTHING). Checker demo không nằm ở đây: admin tạo bằng workflow "Tạo tài khoản
# nhân viên" với một hộp thư thật, để thấy mật khẩu tạm gửi qua email và lần đăng nhập đầu bắt đổi mật khẩu.
#
# Dùng:  COGNITO_USER_POOL_ID=<id> bash infra/scripts/seed-staff-directory.sh [--dry-run]
set -euo pipefail

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *) echo "Tham số lạ: $arg" >&2; exit 2 ;;
  esac
done

if [ -z "${COGNITO_USER_POOL_ID:-}" ]; then
  echo "Thiếu COGNITO_USER_POOL_ID (terraform -chdir=infra/terraform/envs/dev/base output -raw cognito_user_pool_id)" >&2
  exit 2
fi

# tên tài khoản | loại ("NULL" khi không phải operator); vai trò là tên bỏ chữ số (operator2 là operator)
ACCOUNTS=("operator|maker" "operator2|maker" "auditor|NULL" "admin|NULL")
UUID_RE='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

if [ "$DRY_RUN" = 1 ]; then
  echo "[dry-run] pool: $COGNITO_USER_POOL_ID"
  for entry in "${ACCOUNTS[@]}"; do
    echo "[dry-run] ${entry%%|*}.demo@dbs.invalid: đọc sub bằng admin-get-user, in câu lệnh ghi users + staff_directory (kind ${entry##*|})"
  done
  echo "[dry-run] không gọi AWS, không in SQL"
  exit 0
fi

SQL=""
for entry in "${ACCOUNTS[@]}"; do
  name="${entry%%|*}"
  kind="${entry##*|}"
  role="${name%%[0-9]*}"
  email="${name}.demo@dbs.invalid"
  if ! sub="$(aws cognito-idp admin-get-user --user-pool-id "$COGNITO_USER_POOL_ID" --username "$email" \
      --query "UserAttributes[?Name=='sub'].Value | [0]" --output text 2>&1)"; then
    echo "Không đọc được $email trên Cognito (chạy seed-cognito.sh trước):" >&2
    echo "$sub" >&2
    exit 1
  fi
  if ! [[ "$sub" =~ $UUID_RE ]]; then
    echo "sub của $email không phải UUID (seed-cognito.sh đã chạy chưa?)" >&2
    exit 1
  fi
  if [ "$kind" = NULL ]; then kind_sql="NULL"; else kind_sql="'$kind'"; fi
  SQL+="INSERT INTO users (cognito_sub) VALUES ('$sub') ON CONFLICT (cognito_sub) DO NOTHING;"$'\n'
  SQL+="INSERT INTO staff_directory (user_id, email, role, kind) SELECT id, '$email', '$role', $kind_sql FROM users WHERE cognito_sub = '$sub' ON CONFLICT DO NOTHING;"$'\n'
done

printf 'BEGIN;\n%sCOMMIT;\n' "$SQL"
