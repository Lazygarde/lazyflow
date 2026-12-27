# stepgate

AI agent tự viết workflow cho việc của nó. Code bắt nó làm đúng workflow. Bạn xem từng bước và từng subagent chạy trực tiếp trên một trang web local, và chốt những chỗ cần chốt.

Cần Node >= 24. Không có dependency.

## Cài: 3 lệnh

```sh
ln -s "$PWD/bin/wf.mjs" ~/.local/bin/wf
wf install --project ~/code/shop
wf ui
```

- Lệnh 1 chạy trong thư mục stepgate; `~/.local/bin` phải có trong `PATH`.
- `wf install` hiện thay đổi rồi mới hỏi ghi. Nó thêm hook vào `.claude/settings.local.json` và skill vào `.claude/skills/wf/` của project. Không đụng `~/.claude`.
- Antigravity: thêm `--agent antigravity`, xem mục dưới. Cài cả hai cho một project cũng được.
- Sau khi cài: mở phiên `claude` mới trong project.

## Dùng hằng ngày

1. Giao việc như thường. Việc từ 3 bước, agent tự tạo run. Muốn chắc chắn: thêm "dùng wf".
2. Agent gửi link. Trang hiện bước nào đang làm, subagent nào đang làm gì, bằng chứng từng bước.
3. `wf status`: xem nhanh ở terminal. `wf stop`: tắt server; lệnh `wf` sau tự mở lại, app đang mở cũng vậy: thoát app trước.

4. Mở trang là **Toàn cảnh**: mọi run của mọi dự án theo cột Chờ bạn, Đang chạy, Kẹt / lỗi, Xong hôm nay, duyệt được ngay. Vắng quá 5 phút thì có dòng **Từ lần trước bạn xem**: việc nào xong, lỗi, chờ bạn. Cột trái: chọn dự án, tab **Run**, **Flow** và **Luật**.

Dữ liệu nằm ở `~/.stepgate` (đổi bằng `WF_HOME`), cổng 4517 (đổi bằng `WF_PORT`).

## App macOS

`npm run app` dựng và cài vào `~/Applications/stepgate.app` (cần Xcode command line tools). Chạy lại sau khi dời thư mục stepgate hoặc sửa `mac/`.
- Cửa sổ là trang web ở trên. Menu bar và Dock hiện số việc chờ bạn.
- Có việc cần chốt: máy báo, bấm vào là mở đúng run. Chờ quá 1 giờ thì báo lại một lần. Cần cho phép thông báo; lỡ từ chối thì menu bar > **Bật thông báo…**.
- macOS hỏi quyền đọc Desktop khi stepgate nằm ở đó: chọn Allow. Mỗi lần dựng lại app sẽ hỏi lại.
- Đóng cửa sổ: app vẫn ở menu bar. Thoát app: server vẫn chạy.
- App chưa có chữ ký Apple, chỉ dùng trên máy đã dựng nó.

## Chốt

Mục **Cần bạn chốt** nằm trên cùng, chỉ trả lời được trên trang.
- Agent hỏi: chọn một phương án, hoặc viết câu trả lời khác.
- Cổng duyệt: agent không bắt đầu được bước đó khi bạn chưa duyệt. Bước có tên chứa prod, release, migrate, xoá... luôn là cổng.
- Từ chối thì phải ghi lý do vào **Dặn thêm**: agent sửa rồi xin lại.
- Bước đã xong mà chưa ưng: bấm vào bước, **Mở lại bước này**, ghi lý do. Các bước sau chạy lại. Run đã đóng cũng mở lại được.
- Agent nghỉ giữa chừng thì không tự dậy: bấm **Chép lời nhắn** ở run kẹt hoặc bước vừa mở lại, dán vào phiên của nó.
- Không có hạn giờ, không tự duyệt.

## Bằng chứng

Bước có "đạt khi" chỉ đóng được khi có file thật kèm theo, xem ngay trên trang và cạnh nút Duyệt.
- Bước có thể đòi đúng loại: **Log lệnh**, **Ảnh chụp**. Thiếu loại nào thì chưa đóng được, trang ghi rõ còn thiếu gì.
- `wf ghi`: agent chạy lệnh qua `wf run`, tool tự lưu output, mã thoát, commit.
- Khi xin duyệt, trang hiện **Code đổi từ đầu việc**: từng file, bấm vào để xem dòng nào đổi. Tool tự chụp, agent không sửa được.
- `agent nộp`: ảnh, log agent đưa lên. Yếu hơn; file có từ trước khi bước bắt đầu thì bị đánh dấu.
- File nằm ở `~/.stepgate/files`, tối đa 10 MB, tự dọn khi run đã đóng ra khỏi 50 run mới nhất. Token, mật khẩu, khoá API trong log bị thay bằng `[đã che]`; khoá dạng lạ và khoá trong ảnh thì không.
- Đừng cho phép sẵn `Bash(wf *)`: `wf run` chạy được mọi lệnh.

## Flow: làm lần sau tốt hơn lần trước

Mỗi loại việc (`bug`, `release`...) trong dự án có một flow. Agent lấy flow ra, chỉnh theo việc mới; xong việc thì giữ nguyên hoặc cải thiện thành bản mới.
- Trang hiện `Flow release v3 → v4` và lý do. Bấm vào để xem từng bản, **Quay lại v3** nếu không ưng.
- Tab **Flow**: flow của mọi dự án, bước nào chậm, bước nào hay phải làm lại, đã dùng cho run nào.
- Cổng duyệt trong flow: agent không tự bỏ được.
- `wf flow`: xem ở terminal. Các worktree của một repo dùng chung flow, luật và ghi nhớ.
- Tab **Luật**: agent đề xuất luật cho dự án, bạn duyệt mới có hiệu lực (không có thông báo), hoặc tự thêm, sửa, bỏ. **Ghi nhớ** agent tự ghi cho phiên sau; 14 ngày không ai mở thì hết hạn.

## Guard: chặn lệnh Bash

Viết `.stepgate.json` ở gốc project, rồi chạy lại `wf install`:

```json
{"guard": [{"match": "npm publish", "step": "phát hành"}, "deploy.*prod"]}
```

- Lệnh khớp `match` chỉ chạy được khi bước cổng có tên khớp `step` đang chạy. Chỉ ghi regex: cổng nào cũng mở được, nên việc có nhiều cổng thì ghi `step`.
- Server tắt hoặc file hỏng: lệnh bị chặn, không lọt.
- Tắt guard: xoá `guard` trong file, chạy lại `wf install`.
- Chuyển thư mục stepgate: chạy lại `wf install`. Nếu không, project có guard bị chặn mọi lệnh Bash.

## Antigravity

`wf install --agent antigravity --project ~/code/shop`, rồi mở hội thoại mới. Có đủ như Claude Code: tự tạo run, cổng duyệt, guard, hiện subagent, chặn dừng giữa chừng.
- File nằm ở `.agents/` của project và chứa đường dẫn máy này: đừng commit. Chỗ đã có hook khác thì giữ nguyên.
- Đổi `.stepgate.json` hoặc dời stepgate: chạy lại lệnh trên.

## Codex, pi, agent khác

- Dán kết quả `wf guide` vào prompt, hoặc bảo agent chạy `wf guide`.
- Giao một bước: dòng đầu prompt là `Chạy wf brief r7k2/s3.1, báo bằng --as "codex"`.
- Codex trong sandbox cần `-c sandbox_workspace_write.network_access=true` (mở toàn bộ mạng).
- Hook và guard chỉ có trên Claude Code (>= 2.1.295) và Antigravity. Agent khác chỉ bị ràng buộc khi gọi `wf`.

## Gỡ

Thoát app. `wf uninstall --project ~/code/shop`, `wf stop`, rồi xoá `~/Applications/stepgate.app`, `~/.local/bin/wf` và `~/.stepgate`.

## Giới hạn

Đây là cổng quy trình, không phải lớp bảo mật. Nó chặn agent làm tắt, không chặn agent cố phá: chương trình local nào cũng có thể giả câu trả lời hoặc sửa file, và guard chỉ so chữ trong lệnh.
