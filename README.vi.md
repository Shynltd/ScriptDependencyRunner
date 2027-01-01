# Script & Dependency Runner

[English](README.md)

Chạy và debug script trong `package.json` ngay từ thanh trạng thái, theo phong cách JetBrains, và cài dependency còn thiếu cho Node.js lẫn Python chỉ với một cú bấm. Hỗ trợ npm, yarn, pnpm, bun, pip, venv và monorepo.

## Cách dùng

| Thao tác | Phím tắt |
| --- | --- |
| Tìm và chạy script | `Alt+Shift+F10` |
| Tìm và debug script | `Alt+Shift+F9` |
| Chạy lại script gần nhất | `Ctrl+Shift+F10` |

- **Thanh trạng thái**: di chuột vào `Scripts` để hiện danh sách script, mỗi script có nút Run và Debug (Restart và Stop khi đang chạy) cùng lệnh mà nó chạy. Bấm vào `Scripts` để mở hộp tìm kiếm.
- **Hộp tìm kiếm**: gõ tên script, tên package hoặc nội dung lệnh. Script vừa dùng nằm trên cùng. Mỗi dòng có nút Debug, Run with Arguments, Go to Definition, và Stop khi script đang chạy.
- **Kiểm tra dependency**: extension quét liên tục (khoảng 1,5 giây một lần). Project nào thiếu dependency sẽ có một popup riêng, gồm link tới `package.json` và nút ghi rõ lệnh sẽ chạy, ví dụ `Run "pnpm install"`. Lệnh **Install Dependencies** trong Command Palette làm việc này thủ công, và bật lại các popup đã chọn Don't ask again.
- **Python**: kiểm tra `requirements.txt` (kể cả file được gọi bằng `-r` và phiên bản ghi bằng `==`) với venv gần nhất, hoặc môi trường đang chọn trong extension Python. Chưa có venv thì popup đề nghị tạo `.venv` rồi cài. Lệnh **Create Python Virtual Environment** tạo venv thủ công. Project dùng uv, poetry, pdm hoặc pipenv được bỏ qua.
- **Tạo `requirements.txt`**: project Python chưa khai báo dependency sẽ có popup tạo file từ các câu `import`. Package có trong venv được ghi kèm phiên bản; package chưa cài nằm ở phần riêng vì tên chỉ là suy đoán, nên kiểm tra trước khi cài. File có sẵn không bao giờ bị ghi đè. Lệnh thủ công: **Create Python requirements.txt**.
- **Trong `package.json`**: nút Run / Restart / Stop phía trên mỗi script.

Chạy một script đang chạy sẽ dừng và khởi động lại script đó.

## Cài đặt

| Setting | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `npmScriptRunner.packageManager` | `auto` | `auto` dựa vào trường `packageManager`, rồi lockfile gần nhất, rồi npm |
| `npmScriptRunner.exclude` | `node_modules`, `dist`, ... | Thư mục bỏ qua khi tìm `package.json` |
| `npmScriptRunner.checkDependencies` | `true` | Hỏi cài dependency khi project chưa cài |
| `npmScriptRunner.codeLens` | `true` | Hiện nút Run trong `package.json` |

## Phát triển

- `npm install`, rồi nhấn `F5` để mở cửa sổ thử nghiệm.
- `npm test`: kiểm tra kiểu và unit test.
- `npm run test:vscode`: test trong VS Code thật.
- `npm run package`: tạo file `.vsix`.
