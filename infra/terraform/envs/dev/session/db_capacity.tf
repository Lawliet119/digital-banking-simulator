# Trần số task ECS theo cỡ RDS (kế hoạch tài khoản nóng, chặng 0a). Thay ràng buộc cứng «tổng task ≤ 6» vốn chỉ đúng
# với db.t4g.micro.
#
# Công thức (docs/03 §13.2, database-design §6.4):
#   số task × DATABASE_POOL_MAX (10) + 5 (migrate, quản trị) ≤ kết nối dùng được
#   kết nối dùng được = max_connections − 3 (superuser_reserved_connections) − 2 (reserved_connections)
# Trần tính cho tổng api + worker, ở cả trạng thái ổn định lẫn lúc co giãn tối đa. Lúc deploy không nhân đôi vì api
# đặt `deployment_maximum_percent = 100` (BL-234, ecs.tf).
#
# max_connections của từng cỡ:
# - db.t4g.micro 79, db.t4g.small 181: mặc định của AWS, đo thật bằng `SHOW max_connections;` (DBS-66, BL-234).
#   Trần: micro (74 − 5) / 10 → 6 task (như cũ), small (176 − 5) / 10 → 17 task.
# - db.m7g.large, db.m7g.xlarge: chưa đo. Không tin công thức mặc định `LEAST({DBInstanceClassMemory/9531392}, 5000)`
#   vì DBInstanceClassMemory nhỏ hơn RAM danh định một lượng không công bố (micro 1 GiB chỉ cho 79). Thay vào đó đặt
#   tường minh trong parameter group (rds.tf), thấp hơn hẳn công thức nên không thiếu RAM: large (8 GiB) 200 → 19 task,
#   xlarge (16 GiB) 400 → 39 task. Phiên đo vẫn kiểm lại bằng `SHOW max_connections;`.
# Cỡ khác: plan bị chặn ở validation của `db_instance_class`; muốn thêm thì đo hoặc đặt tường minh rồi thêm vào map.
locals {
  db_max_connections_default = {
    "db.t4g.micro" = 79
    "db.t4g.small" = 181
  }
  db_max_connections_pinned = {
    "db.m7g.large"  = 200
    "db.m7g.xlarge" = 400
  }
  db_max_connections    = merge(local.db_max_connections_default, local.db_max_connections_pinned)
  db_usable_connections = local.db_max_connections[var.db_instance_class] - 5
  db_task_cap           = floor((local.db_usable_connections - 5) / 10)
}

output "db_task_cap" {
  description = "Tổng số task api + worker tối đa mà cỡ RDS hiện tại cho phép (db_capacity.tf)."
  value       = local.db_task_cap
}
