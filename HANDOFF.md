# HANDOFF: stepgate

Cập nhật: 27/12/2026. Đọc file này trước, rồi `docs/SPEC.md` (contract) và `README.md` (cách dùng).

## Tình hình
MVP chạy được. Agent tự viết workflow bằng `wf`, code buộc làm đúng thứ tự, chủ theo dõi và chốt trên http://127.0.0.1:4517.
Đang dùng thật ở dự án holysheet (chỉ thư mục chính, chưa cài ở các worktree).

## Bối cảnh
- Ưu tiên số 1 của chủ: chữ cực ngắn, đủ ý, đúng keyword. Giới hạn chặn bằng code (`LIMITS`), vượt là lỗi, không tự cắt.
- Luật cho agent phải là nguyên tắc chung, không vá theo từng tình huống.
- Chỉ server ghi dữ liệu; mỗi run một file JSON ở `~/.stepgate/runs`.
- `src/contract.mjs` là nguồn duy nhất cho hằng số, giới hạn, câu lỗi. Đổi hành vi thì sửa cả `docs/SPEC.md` (test chặn quá 250 dòng, đang đủ 250).
- Run thuộc phiên tạo nó; phiên khác nhận bằng `wf take`. Worker không bao giờ take.
- Hook không báo hết mọi việc: `TaskStop` không bắn `SubagentStop`, nên thẻ được đóng ở `PostToolUse` của `TaskStop`.
- Duyệt chỉ có giá trị cho đúng code lúc xin (`src/gitstate.mjs`): code đổi thì câu hỏi hoặc lần duyệt tự hết hiệu lực (`E_STALE`). Không kiểm nữa khi bước đã chạy; thư mục ngoài git thì không kiểm.
- Luật và ghi nhớ (`docs/PROJECT.md`): theo dự án, ở `~/.stepgate/projects`. Agent đề xuất luật (`wf rule add`), chủ duyệt trên tab Luật mới có hiệu lực. Ghi nhớ (`wf memo add`) agent tự ghi, 14 ngày không ai mở thì hết hạn. SessionStart, `wf new`, `wf brief` đưa cho agent.
- Flow (`docs/FLOWS.md`): mỗi dự án + loại việc có một quy trình lưu lại, nhiều bản, ở `~/.stepgate/flows`. `wf new` bắt đọc bản hiện tại, `wf finish` bắt chốt giữ, cải thiện hay không lưu. Lưu tự động, chủ quay lại bản cũ trên trang.
- `accept` ("đạt khi") là chỗ ghi bài học vào bước đã có, để flow không phình ra. Bước có `accept` chỉ đóng được khi có file thật.
- Bằng chứng (`docs/EVIDENCE.md`): `wf run` tự ghi output, mã thoát, commit; `--file` nhận ảnh, log. File nằm ở `~/.stepgate/files`. Chỉ ảnh được gửi như ảnh, còn lại là chữ thuần, vì trang này có nút Duyệt. `wf run` không được miễn guard.
- Diff cạnh nút Duyệt: `codeFor` (server) làm việc với git trước khi vào hàng đợi, vì hook chờ ở đó. `filesOf` không tính diff, nên nó không thay được bằng chứng.
- Toàn cảnh là trang mở đầu, chỉ có ở `web/app.js` (`homeView`), server không đổi. `laneOf` là luật chung cho ô số và cột. Thẻ chốt nhận `run` làm tham số, vì trang này hiện việc của nhiều run.
- Giao diện (`web/`): danh sách run bên trái, thẻ chốt, các bước, `Diễn biến`. CSP cấm style inline và `url(`: icon là SVG trong `ICONS`, thanh tiến độ là từng đoạn. Nút Duyệt chỉ tô đậm khi không có lệnh lỗi và có file.
- `proof` của bước: loại bằng chứng phải có (`log`, `image`), đi theo flow như `accept`.
- Chủ mở lại bước đã xong (`reopenStep`), cả khi run đã đóng hoặc bước sau đang chạy. Lý do giữ trong sự kiện `reopen` tới khi bước xong lại. Agent biết ở lượt kế, không bị đánh thức.
- Thống kê flow (`flowStats`) chỉ tính run có `base`: run tạo ra flow dùng id bước khác.
- App macOS chỉ là vỏ của trang, thêm số chờ, thông báo, và báo lại một lần khi chờ quá 1 giờ (`WF_REMIND_S` để thử). Phải nằm ở `~/Applications`: từ `/tmp` macOS không cho thông báo. Trang bị che thì WebKit không vẽ, chụp màn hình sẽ thấy trống.
- Guard: luật `{match, step}` chỉ mở khi bước cổng có tên khớp `step` đang chạy; luật chỉ có regex thì cổng nào cũng mở. Holysheet đang bật.
- `UserPromptSubmit` nhắc agent đối chiếu workflow với thực tế mỗi khi chủ nhắn hoặc subagent nền báo về.

| Phần | File |
|---|---|
| Luật, trạng thái | `src/core.mjs`, `src/contract.mjs` |
| Server, lưu trữ, CLI | `src/server.mjs`, `src/store.mjs`, `src/client.mjs`, `bin/wf.mjs` |
| Flow | `src/flows.mjs`, `docs/FLOWS.md` |
| Luật, ghi nhớ | `src/projects.mjs`, `docs/PROJECT.md` |
| Bằng chứng, diff | `src/recorder.mjs`, `src/secrets.mjs`, `src/evidence.mjs`, `docs/EVIDENCE.md` |
| Trang web | `web/` |
| App macOS | `mac/main.swift`, `mac/build.sh` (`npm run app`) |
| Hook, cài/gỡ | `src/hook-client.mjs`, `src/hook-server.mjs`, `src/install.mjs` |
| Antigravity | `src/antigravity.mjs`, `skill/antigravity.md`, `docs/ANTIGRAVITY.md` |
| Dạy agent | `skill/SKILL.md`, `src/guide.mjs` |

## Đánh giá
- `npm test`: 231/231.
- Chạy với Claude thật, đều đạt: sửa bug có cổng prod và server chết giữa chừng (a), R&D (b), Codex làm worker (c), giao việc không nhắc `wf` (d), worker Claude ở tab khác (e), ba lỗi nối tiếp dùng chung một flow, việc cuối từ worktree (f).
- Sau các lần chạy đó, `TaskStop` và `UserPromptSubmit` mới được thêm. Đã chạy lại a (có cổng prod); b-e thì chưa. `UserPromptSubmit` đã thử thật 2 tình huống, mỗi cái một lần; `TaskStop` mới có unit test.
- Sau khi thêm bằng chứng, đã chạy lại a và f. f đạt hết; a trượt một mục: hai subagent không chồng nhau, vì bước "hỏi chủ" có `accept` nên bị `E_PROOF`. Đã thêm một câu vào skill, chưa chạy lại. Agent thật mới dùng `wf run`; `--file` với ảnh chụp mới có test tự động.
- Antigravity: đã chạy thật bằng `agy` 1.6.4 trên dự án tạm: tự tạo run, subagent, từ chối rồi duyệt cổng, lưu flow, guard chặn làm tắt, Stop chặn dừng. App và IDE chưa thử.
- Chưa thử: chờ chốt nhiều giờ, `pi`, Safari/Firefox, việc 1-2 bước có bị tạo run thừa không.
- Hạn chế đã biết:
  - File chứng minh có làm, không chứng minh làm đúng: agent vẫn chọn lệnh và ảnh nào để nộp.
  - Là cổng quy trình, không phải lớp bảo mật.
  - Subagent foreground không hiện việc đang làm, trừ khi nó tự gọi `wf agent ... doing`.
  - Trên điện thoại, bảng chi tiết che nút chốt, phải bấm "Đóng".
  - Hook và lệnh `wf` trỏ thẳng vào thư mục này: dời thư mục thì tạo lại link và chạy lại `wf install`.

## Việc tiếp theo
1. Xem agent thật dùng luật và ghi nhớ ra sao: mới có test tự động.
2. Chạy lại `npm run e2e -- a|b|c|d|e|f` (gọi model thật, tốn tiền), thêm kịch bản dừng subagent bằng `TaskStop`.
3. Thử việc 1-2 bước và phiên chờ chốt nhiều giờ.

## Lệnh hay dùng
```sh
npm test
wf install --project <dự án>   # chạy lại sau khi sửa skill/ hoặc danh sách hook
wf stop && wf status           # nạp code server mới, dữ liệu giữ nguyên
```
