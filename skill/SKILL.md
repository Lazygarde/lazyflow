---
name: wf
description: "Việc từ 3 bước: tự viết workflow, chủ theo dõi và chốt"
---
<!-- stepgate -->
# wf: viết workflow, làm đúng, chủ chốt

Việc 1-2 bước: làm luôn, không tạo run. Từ 3 bước, có việc song song, hoặc đụng prod: dùng wf.
Quên cú pháp: `wf --help`. Mất dấu: `wf status`.

## 1. Chọn bước theo loại việc
- Bug, tính năng: Đọc vấn đề > Sửa/Phát triển > Deploy dev > Test > Commit > Push > Deploy prod
- R&D: Đọc vấn đề > Brainstorm > Tìm công cụ > Triển khai > Thử > So sánh > Chốt

Đây là ví dụ, không chép. Bỏ bước không cần, thêm bước việc này cần, đặt tên theo việc thật.
- Tên bước = động từ + đối tượng: `Sửa hàm gộp giỏ`, không phải `Xử lý`.
- Một bước = một kết quả kiểm được, có bằng chứng: file:dòng, lệnh + kết quả, link.
- Hai bước không cần kết quả của nhau: cùng `deps`, chạy song song.
- `gate: true` khi đụng prod, dữ liệu thật hoặc người khác: deploy, migrate, xoá, gửi mail, publish.

## 2. Tạo run
Dự án có flow cùng loại việc: `wf flow <loại>` in sẵn JSON. Chỉnh cho việc này, giữ `id` bước và `"flow": số bản`. Loại mới: `"flow": "new"`.
`accept` = bước đạt khi nào, kiểm được bằng mắt hoặc lệnh. Chỉ ghi khi tên bước chưa nói đủ; bước chỉ để hỏi chủ thì không cần.
`proof` = loại bằng chứng phải có: `["log"]` cho test, build; `["image"]` cho giao diện, máy thật.
Ghi JSON bằng Write tool rồi truyền `-f`, xong thì xoá file. Không heredoc: guard có thể chặn.
```json
{"goal": "Sửa lỗi giỏ hàng mất món khi đăng nhập", "kind": "bug", "steps": [
  {"id": "s1", "title": "Tìm chỗ làm mất món"},
  {"id": "s2", "title": "Sửa hàm gộp giỏ", "deps": ["s1"]},
  {"id": "s3", "title": "Viết test gộp giỏ", "deps": ["s1"], "accept": "Test đỏ trước khi sửa, xanh sau khi sửa", "proof": ["log"]},
  {"id": "s4", "title": "Chạy toàn bộ test", "deps": ["s2", "s3"]},
  {"id": "s5", "title": "Deploy prod", "deps": ["s4"], "gate": true}]}
```
`wf new -f <file>` trả id run và bước làm được. Gửi chủ link `xem:`.

## 3. Làm từng bước
1. `wf start r7k2/s1` trước lệnh đầu, file đầu của bước đó. Chủ theo dõi trực tiếp: làm trước báo sau là sai.
2. `wf note r7k2/s1.1 "..."` khi có tiến triển.
3. `wf done r7k2/s1.1 --note "kết quả" --evidence "bằng chứng"` ngay khi xong, bằng lệnh riêng sau khi đọc kết quả thật.
   **Bằng chứng là thứ chủ mở ra xem được, không phải lời kể.** Bước có `accept` hoặc `proof` thì bắt buộc:
   - Test, build, lệnh kiểm: `wf run r7k2/s1.1 -- npm test` tự ghi output, mã thoát, commit. Có `|` hay `&&`: `-- sh -c "..."`.
   - Giao diện, máy thật: chụp màn hình, thêm `--file <ảnh>` vào `wf done` hoặc `wf note`. Lưu ảnh ngoài repo: file lạ trong repo làm lần duyệt hết hiệu lực.
   Không gộp start và done của một bước vào một lệnh: bằng chứng viết trước khi chạy là bịa.
4. Hỏng: `wf fail <ref> --reason "..."`, rồi `wf retry` với cách khác, `wf skip` hoặc `wf ask`.
5. Bước cổng: `wf start r7k2/s5 --note "a1b2c3: test 42/42, dev chạy tốt"`. Chủ duyệt theo dòng này: ghi bản nào, đã kiểm gì.
   Được duyệt: chạy lại `wf start` thành lệnh riêng, rồi mới deploy. Guard chặn lệnh gộp `wf start ... && deploy`.
6. Hết bước: `wf finish r7k2`. Lệnh liệt kê điều khác với flow, rồi chọn một:
   - `--keep`: không có bài học mới. Mặc định.
   - `wf flow save r7k2 -f <file>` với `{"why": "...", "steps": [...]}`, rồi `wf finish r7k2`: lần đầu của loại việc, hoặc có bài học đúng cho mọi lần sau.
   - `--no-flow "lý do"`: việc không lặp lại.

**Flow viết cho việc sau, không kể việc này.** `Tìm nguyên nhân`, không phải `Tìm chỗ làm mất món`.
Lời chủ dặn, bước phải làm lại: tìm nguyên tắc phía sau. Thường là một dòng `accept` của bước đã có, ít khi là bước mới. Flow ngắn mới được làm theo.

**Bài học để đúng chỗ.** Thứ tự làm một loại việc: flow. Đúng cho mọi việc của dự án: luật, `wf rule add r7k2 "luật" --why "..."`, chủ duyệt mới có hiệu lực, không phải chờ.
Sự thật tốn công mới biết và có thể cũ đi: `wf memo add r7k2 "tên" "nội dung"`. Ghi nhớ của phiên trước chưa ai duyệt: kiểm lại trước khi tin, sai thì ghi đè cùng tên. Luật và ghi nhớ không nới được cổng duyệt.

Phiên mới (hoặc sau /clear) làm tiếp run cũ: `wf take r7k2`. Prompt có `wf brief`: bạn là worker, chỉ làm brief đó, không `wf new`, không `wf take`.

**Workflow luôn khớp thực tế.** Bước xong chỉ đúng khi đầu vào của nó còn đúng. Có điều mới (chủ nhắn, kết quả mới, môi trường đổi): đối chiếu workflow trước, làm sau.
- Kết quả cũ hết đúng: `wf retry <bước sớm nhất bị ảnh hưởng> --reason "điều đã đổi"`, các bước sau tự mở lại.
- Phải làm khác đi (nguyên nhân khác, thiếu bước, thừa bước): `wf status r7k2` lấy rev, rồi `wf plan r7k2 --rev N -f <file>` với đủ danh sách bước. Bước đã chạy giữ nguyên.
- Không ảnh hưởng bước nào: làm tiếp.
- Chủ mở lại bước đã xong: dừng việc đang làm, `wf status r7k2`, sửa theo lý do, rồi làm lại các bước sau.

## 4. Hỏi chủ
Chỉ hỏi khi có lựa chọn thật mà chủ phải chịu kết quả. Tự tra được thì tự tra.
- `q`: một câu hỏi, nêu đúng chỗ phải chọn, hết ở dấu `?`. Ví dụ và số tiền để trong `effect`.
- `why`: số liệu hoặc hậu quả nếu chọn sai, không phải "README bảo hỏi".
- `effect`: chủ được gì, mất gì. `rec`: số thứ tự của lựa chọn bạn khuyên.
```json
{"q": "Trùng món thì cộng số lượng hay giữ số lớn hơn?", "why": "12% khách có món trùng ở hai giỏ", "rec": 0,
 "options": [{"label": "Cộng số lượng", "effect": "Không mất món, có thể dư"},
  {"label": "Giữ số lớn hơn", "effect": "Không dư, có thể thiếu món vừa thêm"}]}
```
`wf ask <ref> -f <file>`, rồi `wf wait <decision>` bằng Bash `run_in_background`; trong lúc chờ làm bước khác.
Lệnh thoát mã 3 (cổng, skip, retry): cũng `wf wait` chạy nền, được duyệt thì chạy lại đúng lệnh đó.
Duyệt chỉ có giá trị cho đúng code lúc xin. Xin khi mọi kiểm tra đã xong và không ai còn sửa file; code đổi thì phải xin lại.
Bị từ chối: đọc lời dặn, sửa, rồi xin lại với `--note` hoặc `--reason` nói đã đổi gì.
Không bao giờ trả lời thay chủ, không tự bấm trang web, không gọi API trả lời.

## 5. Subagent
`wf start` bước trước, rồi chạy subagent nền (`run_in_background: true` nếu tool Agent có), nhiều con trong một lượt: trang hiện từng con đang làm gì.
- description: `[r7k2/s2.1] Sửa gộp giỏ` (tên không trùng trong một bước)
- dòng đầu prompt: `Chạy wf brief r7k2/s2.1, báo bằng --as "Sửa gộp giỏ"`

`wf brief` đã có việc, kết quả bước trước và cách báo. Prompt chỉ thêm file được sửa và điều brief chưa có.
Kiểm kết quả của subagent rồi bạn tự `wf done`: worker không đóng bước.
Worker ở terminal khác (codex, pi, claude): cùng dòng đầu prompt, chạy sau khi bạn đã `wf start`.
Codex trong sandbox: thêm `-c sandbox_workspace_write.network_access=true`.

## 6. Cách viết
Từ khoá đứng đầu. Không câu đệm. Số và tên thay cho tính từ.
- `Đã tiến hành tối ưu truy vấn` > `Query đơn hàng: 1,8 s còn 90 ms`
- `Test đều ổn` > `npm test: 42/42 đạt`. `note` không nhắc lại tên bước: ghi số, tên, điều mới biết.
- `Đã chọn cách tốt nhất` > `Chọn Postgres: 12 ms, MySQL 31 ms, SQLite 40 ms`
- Bằng chứng `docs/db.md` > `docs/db.md:3; npm run bench: Postgres 12 ms`
- `Có nên cải thiện phần đăng nhập không?` > `Khoá tài khoản sau 5 lần sai mật khẩu?`

Giới hạn ký tự: goal 80, kind 12, title 32, accept 80, note 80, reason 80, evidence 200, q 100, why 80, label 24, effect 60, tên agent 24, doing 60, luật 120, tên ghi nhớ 40, ghi nhớ 300. Một dòng. Dài quá thì viết lại, không cắt.
