# ADR 0008　0.172.0 のターン開始前エラーを合成ログで診断する

監督者の一回の観測では、プロセスが終了値0を返し、マーカー応答と `turn.completed` があっても、`thread.started` と `turn.started` の間に5件の `item.completed`（`error`）があった。監督者が確認した固定タグの送出実装は構成警告などもこの型に写像する。イベントの位置や本文から原因・安全性は特定できないため、診断は証拠採用不可の分類で終了する。本作業で公式ソースの再取得やバイナリの再観測は行っていない。[固定タグの型定義](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/exec/src/exec_events.rs)・[JSONL 送出処理](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/exec/src/event_processor_with_jsonl_output.rs)

実行記録で版・thread・JSONL の全バイトの SHA-256・プロセス終了状態を指定する。照合対象は「thread 開始 → 異なる ID のエラー5件 → ターン開始 → 合成マーカー応答1件 → ターン終了」の順に限る。応答文と終端の `usage`（入力、キャッシュ読取り、キャッシュ書込み、出力、推論出力の5カウンター）は合成例の条件である。実プローブの本文・カウンター構成や値、0.172.0 全体との互換性は未確認。読取上限は実行記録16 KiB、JSONL 1 MiB、1行64 KiB。

| 分類 | 条件 | 診断 CLI 終了値 |
| --- | --- | --- |
| `zero_exit_with_pre_turn_errors` | 指定した列が最後まで一致し、プロセスの終了値0・シグナルなし | 1 |
| `process_not_clean` | 指定した列が最後まで一致し、プロセスが異常終了 | 2 |
| `outside_profile` | 指定外の版・順序・項目、終端の欠落や追記、入力の破損・読取エラーなど | 2 |

トップレベルの `error`、`turn.failed`、ターン中のエラー項目、終端後の行は `outside_profile` に分類する。全区分で `evidence_eligible` は `false`。出力は分類とこの真偽値だけで、本文・ID・パスの転記、終了証跡の生成、次の操作の提案は行わない。照合は監督者の指定した入力の組に対するものであり、出所の認証は監督者が担う。
