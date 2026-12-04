mock_provider "aws" {
  # BL-051: ARN SNS giả đúng định dạng cho alarm_actions (provider kiểm định dạng khi apply).
  mock_resource "aws_sns_topic" {
    defaults = {
      arn = "arn:aws:sns:ap-southeast-1:123456789012:dbs-dev-alarms"
    }
  }
  # Giá trị giả đúng định dạng id của Cognito: khi nhánh này nằm cùng stack có Cognito (DBS-54),
  # provider kiểm định dạng khi apply. Không ảnh hưởng gì khi stack chưa có Cognito.
  mock_resource "aws_cognito_user_pool" {
    defaults = {
      id = "ap-southeast-1_ABCDEFGHI"
    }
  }
}

variables {
  account_id = "123456789012"
}

# TC-73-01, TC-154-05: hai queue chính theo ADR-03 (visibility 30 s, long polling 20 s, giữ 4 ngày), SSE-KMS bằng CMK
run "main_queues" {
  command = apply

  assert {
    condition     = aws_sqs_queue.main["risk"].name == "dbs-dev-risk-events" && aws_sqs_queue.main["notification"].name == "dbs-dev-notification-events"
    error_message = "main queues must be dbs-dev-risk-events and dbs-dev-notification-events"
  }

  assert {
    condition = alltrue([for q in aws_sqs_queue.main : (
      q.visibility_timeout_seconds == 30 &&
      q.receive_wait_time_seconds == 20 &&
      q.message_retention_seconds == 345600 &&
      q.delay_seconds == 0 &&
      q.kms_master_key_id == aws_kms_key.main.arn &&
      q.kms_data_key_reuse_period_seconds == 300 &&
      q.sqs_managed_sse_enabled != true
    )])
    error_message = "main queues: visibility 30, wait 20, retention 4 days, no delay, CMK with 300s reuse, no SSE-SQS"
  }
}

# TC-73-02, TC-154-05: DLQ giữ 6 ngày: lâu hơn queue chính, ngắn hơn 7 ngày processed_events, SSE-KMS bằng CMK
run "dead_letter_queues" {
  command = apply

  assert {
    condition     = aws_sqs_queue.dlq["risk"].name == "dbs-dev-risk-events-dlq" && aws_sqs_queue.dlq["notification"].name == "dbs-dev-notification-events-dlq"
    error_message = "DLQs must be named <main>-dlq"
  }

  assert {
    condition = alltrue([for k, q in aws_sqs_queue.dlq : (
      q.message_retention_seconds == 518400 &&
      q.message_retention_seconds > aws_sqs_queue.main[k].message_retention_seconds &&
      q.message_retention_seconds < 604800 &&
      q.kms_master_key_id == aws_kms_key.main.arn &&
      q.kms_data_key_reuse_period_seconds == 300 &&
      q.sqs_managed_sse_enabled != true
    )])
    error_message = "DLQs: retention 6 days (> main, < 7 days of processed_events), CMK with 300s reuse, no SSE-SQS"
  }
}

# TC-73-03: mỗi queue chính chuyển sang DLQ của chính nó sau 5 lần nhận
run "redrive_policy" {
  command = apply

  assert {
    condition = alltrue([for k, q in aws_sqs_queue.main : (
      jsondecode(q.redrive_policy).maxReceiveCount == 5 &&
      jsondecode(q.redrive_policy).deadLetterTargetArn == aws_sqs_queue.dlq[k].arn
    )])
    error_message = "each main queue must redrive to its own DLQ after 5 receives"
  }

  assert {
    condition     = aws_sqs_queue.dlq["risk"].arn != aws_sqs_queue.dlq["notification"].arn
    error_message = "the two DLQs must be distinct"
  }
}

# TC-73-04: DLQ chỉ nhận từ đúng queue chính của nó
run "redrive_allow_policy" {
  command = apply

  assert {
    condition = alltrue([for k, p in aws_sqs_queue_redrive_allow_policy.dlq : (
      p.queue_url == aws_sqs_queue.dlq[k].id &&
      jsondecode(p.redrive_allow_policy).redrivePermission == "byQueue" &&
      jsondecode(p.redrive_allow_policy).sourceQueueArns == [aws_sqs_queue.main[k].arn]
    )])
    error_message = "each DLQ must accept only its own main queue (byQueue)"
  }
}

# TC-154-05: queue standard dùng CMK, không lẫn SSE-SQS
run "standard_queues_kms" {
  command = apply

  assert {
    condition = alltrue([for q in concat(values(aws_sqs_queue.main), values(aws_sqs_queue.dlq)) : (
      q.fifo_queue != true &&
      q.kms_master_key_id == aws_kms_key.main.arn &&
      q.kms_data_key_reuse_period_seconds == 300 &&
      q.sqs_managed_sse_enabled != true
    )])
    error_message = "queues must be standard with CMK and without SSE-SQS"
  }
}

# TC-73-05, TC-154-06: policy worker: gửi/nhận/xóa ở queue chính, chỉ gửi vào DLQ (message sai schema), KMS qua SQS, không quản trị
run "worker_policy" {
  command = apply

  assert {
    condition     = aws_iam_policy.worker_sqs.name == "dbs-dev-worker-sqs"
    error_message = "worker policy must be dbs-dev-worker-sqs"
  }

  assert {
    condition = length(jsondecode(aws_iam_policy.worker_sqs.policy).Statement) == 3 && alltrue([
      for st in jsondecode(aws_iam_policy.worker_sqs.policy).Statement : st.Effect == "Allow"
    ])
    error_message = "worker policy must have exactly three Allow statements"
  }

  assert {
    condition = (
      toset(one([for st in jsondecode(aws_iam_policy.worker_sqs.policy).Statement : st.Action if st.Sid == "PublishAndConsume"])) == toset(["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"]) &&
      toset(one([for st in jsondecode(aws_iam_policy.worker_sqs.policy).Statement : st.Resource if st.Sid == "PublishAndConsume"])) == toset([for q in aws_sqs_queue.main : q.arn])
    )
    error_message = "PublishAndConsume must grant the five consumer actions on the two main queues only"
  }

  assert {
    condition = (
      one([for st in jsondecode(aws_iam_policy.worker_sqs.policy).Statement : st.Action if st.Sid == "DeadLetterMalformed"]) == "sqs:SendMessage" &&
      toset(one([for st in jsondecode(aws_iam_policy.worker_sqs.policy).Statement : st.Resource if st.Sid == "DeadLetterMalformed"])) == toset([for q in aws_sqs_queue.dlq : q.arn])
    )
    error_message = "DeadLetterMalformed must grant only sqs:SendMessage on the two DLQs"
  }

  assert {
    condition = (
      toset(one([for st in jsondecode(aws_iam_policy.worker_sqs.policy).Statement : st.Action if st.Sid == "KmsForSqs"])) == toset(["kms:GenerateDataKey", "kms:Decrypt"]) &&
      one([for st in jsondecode(aws_iam_policy.worker_sqs.policy).Statement : st.Resource if st.Sid == "KmsForSqs"]) == [aws_kms_key.main.arn] &&
      one([for st in jsondecode(aws_iam_policy.worker_sqs.policy).Statement : st.Condition.StringEquals["kms:ViaService"] if st.Sid == "KmsForSqs"]) == "sqs.ap-southeast-1.amazonaws.com"
    )
    error_message = "KmsForSqs must grant GenerateDataKey and Decrypt on the CMK only via sqs.ap-southeast-1.amazonaws.com"
  }

  assert {
    condition     = !strcontains(aws_iam_policy.worker_sqs.policy, "\"*\"") && !strcontains(aws_iam_policy.worker_sqs.policy, "sqs:*") && !strcontains(aws_iam_policy.worker_sqs.policy, "kms:*") && !strcontains(aws_iam_policy.worker_sqs.policy, "Purge") && !strcontains(aws_iam_policy.worker_sqs.policy, "sqs:DeleteQueue") && !strcontains(aws_iam_policy.worker_sqs.policy, "sqs:Set")
    error_message = "worker policy must not use wildcards or admin actions"
  }
}

# TC-73-06: queue policy của cả 4 queue chặn role task api (kể cả khi role đó lỡ có sqs:*)
run "queue_policy_denies_api" {
  command = apply

  assert {
    condition     = length(aws_sqs_queue_policy.deny_api) == 6
    error_message = "every queue, main and DLQ, must carry the deny policy"
  }

  assert {
    condition = alltrue([for k, p in aws_sqs_queue_policy.deny_api : (
      length(jsondecode(p.policy).Statement) == 2 &&
      one([for st in jsondecode(p.policy).Statement : st.Effect if st.Sid == "DenyApiTaskRole"]) == "Deny" &&
      one([for st in jsondecode(p.policy).Statement : st.Principal if st.Sid == "DenyApiTaskRole"]) == "*" &&
      one([for st in jsondecode(p.policy).Statement : st.Action if st.Sid == "DenyApiTaskRole"]) == "sqs:*" &&
      one([for st in jsondecode(p.policy).Statement : st.Resource if st.Sid == "DenyApiTaskRole"]) == local.sqs_all_queues[k].arn &&
      one([for st in jsondecode(p.policy).Statement : st.Condition.ArnLike["aws:PrincipalArn"] if st.Sid == "DenyApiTaskRole"]) == "arn:aws:iam::123456789012:role/dbs-dev-api-task" &&
      p.queue_url == local.sqs_all_queues[k].id
    )])
    error_message = "each queue policy must deny sqs:* to the dbs-dev-api-task role of this account"
  }
}

# TC-241-01: danh sách cho phép (BL-241): Deny thao tác message với mọi principal ngoài {worker, ops};
# mặc định ops là mọi IAM user của tài khoản (không khóa người sự cố)
run "queue_policy_allow_list_default" {
  command = apply

  assert {
    condition = alltrue([for k, p in aws_sqs_queue_policy.deny_api : (
      one([for st in jsondecode(p.policy).Statement : st.Effect if st.Sid == "DenyMessageActionsExceptAllowList"]) == "Deny" &&
      one([for st in jsondecode(p.policy).Statement : st.Principal if st.Sid == "DenyMessageActionsExceptAllowList"]) == "*" &&
      one([for st in jsondecode(p.policy).Statement : st.Resource if st.Sid == "DenyMessageActionsExceptAllowList"]) == local.sqs_all_queues[k].arn
    )])
    error_message = "every queue must carry a Deny statement for everyone, scoped to that queue"
  }

  assert {
    condition = alltrue([for k, p in aws_sqs_queue_policy.deny_api : (
      toset(one([for st in jsondecode(p.policy).Statement : st.Action if st.Sid == "DenyMessageActionsExceptAllowList"])) ==
      toset(["sqs:SendMessage", "sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:PurgeQueue", "sqs:StartMessageMoveTask"])
    )])
    error_message = "allow-list deny must cover exactly the message-level actions"
  }

  assert {
    condition = alltrue([for k, p in aws_sqs_queue_policy.deny_api : (
      !strcontains(p.policy, "sqs:SetQueueAttributes") &&
      !strcontains(p.policy, "sqs:GetQueueAttributes") &&
      !strcontains(p.policy, "sqs:DeleteQueue") &&
      !strcontains(jsonencode(one([for st in jsondecode(p.policy).Statement : st.Action if st.Sid == "DenyMessageActionsExceptAllowList"])), "sqs:*")
    )])
    error_message = "allow-list deny must not block queue administration (Terraform must still edit the policy)"
  }

  assert {
    condition = alltrue([for k, p in aws_sqs_queue_policy.deny_api : (
      keys(one([for st in jsondecode(p.policy).Statement : st.Condition if st.Sid == "DenyMessageActionsExceptAllowList"])) == ["ArnNotLike"] &&
      toset(one([for st in jsondecode(p.policy).Statement : st.Condition.ArnNotLike["aws:PrincipalArn"] if st.Sid == "DenyMessageActionsExceptAllowList"])) ==
      toset(["arn:aws:iam::123456789012:role/dbs-dev-worker-task", "arn:aws:iam::123456789012:user/*"])
    )])
    error_message = "allow-list must be the worker task role plus, by default, the IAM users of this account (ArnNotLike on aws:PrincipalArn)"
  }

  assert {
    condition = alltrue([for k, p in aws_sqs_queue_policy.deny_api : (
      !contains(one([for st in jsondecode(p.policy).Statement : st.Condition.ArnNotLike["aws:PrincipalArn"] if st.Sid == "DenyMessageActionsExceptAllowList"]), "arn:aws:iam::123456789012:role/dbs-dev-api-task")
    )])
    error_message = "the api task role must never be on the allow-list"
  }
}

# TC-241-02: đặt danh sách ops cụ thể thì thay mặc định "mọi IAM user", worker vẫn luôn có
run "queue_policy_allow_list_explicit_ops" {
  command = apply

  variables {
    sqs_ops_principal_arns = ["arn:aws:iam::123456789012:user/ops-one", "arn:aws:iam::123456789012:role/dbs-incident-admin"]
  }

  assert {
    condition = alltrue([for k, p in aws_sqs_queue_policy.deny_api : (
      toset(one([for st in jsondecode(p.policy).Statement : st.Condition.ArnNotLike["aws:PrincipalArn"] if st.Sid == "DenyMessageActionsExceptAllowList"])) ==
      toset(["arn:aws:iam::123456789012:role/dbs-dev-worker-task", "arn:aws:iam::123456789012:user/ops-one", "arn:aws:iam::123456789012:role/dbs-incident-admin"])
    )])
    error_message = "explicit ops list must replace the all-users default and keep the worker role"
  }
}

run "rejects_non_iam_ops_principal" {
  command = plan

  variables {
    sqs_ops_principal_arns = ["*"]
  }

  expect_failures = [var.sqs_ops_principal_arns]
}

# TC-73-08: output cho DBS-121 (biến môi trường của sqs.config.ts), DBS-120 (policy) và DBS-163 (alarm)
run "exports_for_worker" {
  command = apply

  assert {
    condition = (
      output.sqs_risk_queue_url == aws_sqs_queue.main["risk"].url &&
      output.sqs_notification_queue_url == aws_sqs_queue.main["notification"].url &&
      output.sqs_graph_queue_url == aws_sqs_queue.main["graph"].url &&
      output.sqs_risk_dlq_url == aws_sqs_queue.dlq["risk"].url &&
      output.sqs_notification_dlq_url == aws_sqs_queue.dlq["notification"].url
    )
    error_message = "queue and DLQ urls must be exported"
  }

  assert {
    condition = (
      output.sqs_queue_arns == { risk = aws_sqs_queue.main["risk"].arn, notification = aws_sqs_queue.main["notification"].arn, graph = aws_sqs_queue.main["graph"].arn } &&
      output.sqs_dlq_arns == { risk = aws_sqs_queue.dlq["risk"].arn, notification = aws_sqs_queue.dlq["notification"].arn, graph = aws_sqs_queue.dlq["graph"].arn } &&
      output.sqs_dlq_names == { risk = "dbs-dev-risk-events-dlq", notification = "dbs-dev-notification-events-dlq", graph = "dbs-dev-graph-events-dlq" }
    )
    error_message = "queue and DLQ arn/name maps must have exactly the keys risk, notification and graph"
  }

  assert {
    condition     = output.worker_sqs_policy_arn == aws_iam_policy.worker_sqs.arn
    error_message = "worker policy arn must be exported"
  }
}
