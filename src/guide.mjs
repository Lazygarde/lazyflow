// Text of `wf guide`: everything an agent without the skill (codex, pi) needs. Numbers come from the contract.
import { COUNTS, LIMITS, MAX_FREE_TRIES } from './contract.mjs';

const L = LIMITS;

/** Shared by the guide and skill/SKILL.md (test/guide.test.mjs compares them). */
export const LIMITS_LINE = `Giới hạn ký tự: goal ${L.goal}, kind ${L.kind}, title ${L.title}, accept ${L.accept}, note ${L.note}, reason ${L.reason}, `
  + `evidence ${L.evidence}, q ${L.question}, why ${L.why}, label ${L.optionLabel}, effect ${L.optionEffect}, `
  + `tên agent ${L.agentName}, doing ${L.doing}, luật ${L.rule}, tên ghi nhớ ${L.memoTitle}, ghi nhớ ${L.memo}. Một dòng. Dài quá thì viết lại, không cắt.`;

const NEW = {
  goal: 'Sửa lỗi giỏ hàng mất món khi đăng nhập',
  kind: 'bug',
  steps: [
    { id: 's1', title: 'Tìm chỗ làm mất món' },
    { id: 's2', title: 'Sửa hàm gộp giỏ', deps: ['s1'] },
    { id: 's3', title: 'Viết test gộp giỏ', deps: ['s1'], accept: 'Test đỏ trước khi sửa, xanh sau khi sửa', proof: ['log'] },
    { id: 's4', title: 'Chạy toàn bộ test', deps: ['s2', 's3'] },
    { id: 's5', title: 'Deploy prod', deps: ['s4'], gate: true },
  ],
};
const ASK = {
  q: 'Trùng món thì cộng số lượng hay giữ số lớn hơn?',
  why: '12% khách có món trùng ở hai giỏ',
  options: [
    { label: 'Cộng số lượng', effect: 'Không mất món, có thể dư' },
    { label: 'Giữ số lớn hơn', effect: 'Không dư, có thể thiếu món vừa thêm' },
  ],
  rec: 0,
};

export function guideText() {
  return `wf: tự viết workflow, làm đúng từng bước, chủ theo dõi và chốt trên trang web.
Việc 1-2 bước: làm luôn, không cần wf.

VÒNG LÀM
1. Ghi JSON ra file, rồi: wf new -f <file> (${COUNTS.steps.min}-${COUNTS.steps.max} bước)
${JSON.stringify(NEW)}
2. wf start <run/step> trước lệnh đầu, file đầu của bước đó.
3. wf note <run/step.try> "đang làm gì, tới đâu" khi có tiến triển.
4. wf done <run/step.try> --note "kết quả" --evidence "file:dòng, lệnh + kết quả, link".
   Bằng chứng thật, bắt buộc với bước có accept (đạt khi) hoặc proof (log: từ wf run, image: ảnh):
   - test, build, lệnh kiểm: wf run <run/step.try> -- <lệnh>. Tự ghi output, mã thoát, commit. Có | hay && thì: -- sh -c "...".
   - ảnh, log: thêm --file <file> vào wf done hoặc wf note. Lưu ảnh ngoài repo.
   Lệnh riêng, sau khi đọc kết quả thật. Không gộp start và done của một bước.
5. Hết bước: wf finish <run>. Lệnh này liệt kê điều khác với flow và bắt chốt flow, xem mục FLOW.

FLOW: quy trình của một loại việc trong dự án, dùng lại cho lần sau
- Trước wf new: wf flow xem các loại đã có, wf flow <loại> in sẵn JSON. Chỉnh theo việc này, giữ id bước, giữ "flow": số bản. Loại mới: "flow": "new".
- Cuối việc, chọn một:
  wf finish <run> --keep: không có bài học mới. Đây là mặc định.
  wf flow save <run> -f <file> với {"why": "...", "steps": [...]}, rồi wf finish <run>: lần đầu, hoặc có bài học đúng cho mọi lần sau.
  wf rule add <run> "luật" --why "...": điều đúng cho mọi việc của dự án, chủ duyệt mới có hiệu lực, không phải chờ.
  wf memo add <run> "tên" "nội dung": sự thật tốn công mới biết. Ghi nhớ của phiên trước: kiểm lại trước khi tin.
  wf finish <run> --no-flow "lý do": việc không lặp lại.
- Viết flow cho việc sau, không kể việc này. Lời chủ dặn, bước làm lại: thường là một dòng accept (đạt khi) của bước đã có, ít khi là bước mới.

LUẬT
- Một bước = một kết quả kiểm được. Bước chạy song song: cùng deps.
- gate: true cho bước đụng prod, dữ liệu, người khác. Lệnh thoát mã 3 = chờ chủ.
- Mở cổng: wf start <ref> --note "bản nào, đã kiểm gì". Được duyệt: chạy lại wf start thành lệnh riêng, rồi mới deploy. Duyệt chỉ có giá trị cho đúng code lúc xin: xin khi mọi kiểm tra đã xong, code đổi thì xin lại.
- Lỗi: wf fail <ref> --reason "...", rồi wf retry (lần ${MAX_FREE_TRIES + 1} trở đi phải xin chủ), wf skip hoặc wf ask.
- Workflow luôn khớp thực tế: có điều mới thì đối chiếu trước, làm sau. Bước xong nào hết đúng: wf retry bước sớm nhất bị ảnh hưởng.
- Chủ mở lại bước đã xong (E_OLD_TRY, "chủ mở lại"): dừng việc đang làm, wf status <run>, sửa theo lý do, làm lại các bước sau.
- Đổi kế hoạch: wf status <run> lấy rev, rồi wf plan <run> --rev N -f <file> với đủ danh sách bước.
- Phiên mới làm tiếp run cũ: wf take <run>.
- Prompt có "wf brief": bạn là worker, chỉ làm brief đó, không wf new, không wf take.
- Không trả lời thay chủ. Chủ chỉ chốt trên trang web: wf ui.
- JSON: ghi file rồi -f, không heredoc (guard có thể chặn).
- ${LIMITS_LINE}

HỎI CHỦ
q: một câu, hết ở dấu ?. why: số liệu hoặc hậu quả. effect: chủ được gì, mất gì.
wf ask <run/step.try> -f <file>, rồi chạy nền: wf wait <decision>
${JSON.stringify(ASK)}
Claude Code: Bash với run_in_background. Agent khác: wf wait <decision> --max 60, thoát mã 3 thì gọi lại.
Bước cổng, skip, retry chờ duyệt: wf wait, được duyệt thì chạy lại đúng lệnh cũ.

SUBAGENT CLAUDE
description: [r7k2/s3.1] Tên ngắn
Dòng đầu prompt: Chạy wf brief r7k2/s3.1, báo bằng --as "Tên ngắn"

WORKER Ở TERMINAL KHÁC (codex, pi, claude)
Người giao đã wf start. Worker chạy, rồi làm việc trong brief tới khi xong:
wf brief <ref> --as <tên>
wf agent <ref> start --as <tên>
wf agent <ref> doing "đang làm gì" --as <tên>
wf agent <ref> done --as <tên> (hỏng: fail)
Codex trong sandbox: -c sandbox_workspace_write.network_access=true
Worker ghi kết quả: wf note <ref> "..." --as <tên>. Người giao kiểm rồi mới wf done.
`;
}
