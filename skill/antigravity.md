
## 7. Trong Antigravity
Mục 4, 5 viết theo Claude Code. Ở đây khác ba chỗ:
- Chờ chủ: `run_command` với `wf wait <decision>`, `WaitMsBeforeAsync` 1000: lệnh tự chạy nền, chốt xong bạn được báo. Không gọi lại liên tục.
- Subagent: `invoke_subagent` với `Role` = `[r7k2/s2.1] Sửa gộp giỏ`, dòng đầu `Prompt` = `Chạy wf brief r7k2/s2.1, báo bằng --as "Sửa gộp giỏ"`.
- File JSON: `write_file` vào thư mục tạm, truyền `-f`.
