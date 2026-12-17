#!/usr/bin/env bash
# Đo tải không dùng Cognito: đăng ký operator của token tự ký (`load-operator`) làm maker, bằng load-maker.js chạy trong
# một task Fargate một lần của family `dbs-migrate` (image của api, role dbs_migrator, trong VPC). Chạy SAU db-roles.sh và
# migrate.sh, TRƯỚC prepare-population. Chỉ dùng cho stack đo tải tạm. Chạy lại được.
#
# Dùng:  AWS_PROFILE=<profile> AWS_REGION=ap-southeast-2 bash infra/scripts/load-maker.sh
set -euo pipefail

CLUSTER="${CLUSTER:-dbs-dev}"
SERVICE="${SERVICE:-api}"
FAMILY="${MIGRATE_FAMILY:-dbs-migrate}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PY="$(command -v python3 || command -v python)"

# Mạng của task = mạng của service api (SG này đã được RDS cho vào cổng 5432).
net="$(aws ecs describe-services --cluster "$CLUSTER" --services "$SERVICE" \
  --query 'services[0].networkConfiguration' --output json)"
overrides="$("$PY" -c 'import json,sys; print(json.dumps({"containerOverrides":[{"name":"migrate","command":["node","-e",open(sys.argv[1],encoding="utf-8").read()]}]}))' "$HERE/load-maker.js")"

task="$(aws ecs run-task --cluster "$CLUSTER" --task-definition "$FAMILY" --launch-type FARGATE --count 1 \
  --started-by load-maker --network-configuration "$net" --overrides "$overrides" \
  --query 'tasks[0].taskArn' --output text)"
[ -n "$task" ] && [ "$task" != "None" ] || { echo "run-task không tạo được task" >&2; exit 1; }
aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$task"
code="$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$task" \
  --query "tasks[0].containers[?name=='migrate'].exitCode | [0]" --output text)"
echo "load-maker: task ${task##*/} exit=$code (log: stream migrate/migrate/${task##*/})"
[ "$code" = 0 ]
