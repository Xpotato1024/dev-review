# ADR 0003 Codex exec のリリースタグを指定して再生する

## 版の選択

従来の合成仕様はトークン数3項目を受け取り、ファイル変更の報告を扱わない。監督者が再現した通常の差分報告を受理するため、実行記録の版2に必須の `profile` を設ける。受理する値は `rust-v0.173.0` のみ。版1は従来の仕様と終了証跡 ID を維持する。ログ中のキーから受理条件を切り替えると、欠損したログを別の版として通す危険がある。

終了証跡 ID は選択したプロファイルに結び付ける。どちらの仕様にも合う失敗ログでも、別の版で得た終了証跡は再利用できない。ログの全バイト、repo、候補コミット、計画、試行、thread、プロセス終了結果の照合は [ADR 0002](0002-codex-exit-replay.md) に従う。

## タグの型定義と取り込み範囲

固定タグの `Usage` は5つの `i64` フィールドを持つ。`cache_write_input_tokens` の `serde(default)` はデシリアライズ時の省略に適用され、シリアライズ時の省略指定はない。固定タグの出力を対象とするこのプロファイルでは、`input_tokens`、`cached_input_tokens`、`cache_write_input_tokens`、`output_tokens`、`reasoning_output_tokens` の5項目をすべて要求する。再生器の数値範囲は非負の安全な整数で、キャッシュから読んだ入力数は総入力数以下とする。[固定タグの型定義](https://raw.githubusercontent.com/openai/codex/rust-v0.173.0/codex-rs/exec/src/exec_events.rs)

単一の `thread.started`、`turn.started` に続く item を次の範囲に限る。型定義のコメントは、ファイル変更をパッチの成否確定後に完了イベント1件で報告し、todo リストを計画の開始・更新・ターン終了に合わせて報告すると説明している。表の受理条件はこの再生器が対応する組み合わせを示す。[固定タグの項目定義](https://raw.githubusercontent.com/openai/codex/rust-v0.173.0/codex-rs/exec/src/exec_events.rs)

| item | 受理する順序と値 |
| --- | --- |
| `agent_message`、`reasoning` | `text` を持つ単発の `item.completed` |
| `file_change` | 開始を伴わない `item.completed`。状態は `completed` または `failed`。`changes` の各行は文字列の `path` と `add`・`update`・`delete` のいずれかの `kind` を持つ |
| `command_execution` | 同じ ID とコマンドの開始、完了の順。開始時は `in_progress` と終了値 `null`、完了時は `completed` と 0 または `failed` と非ゼロの符号付き32ビット整数 |
| `todo_list` | 同じ ID の開始、0回以上の更新、完了。`items` に文字列の `text` と真偽値の `completed` を持つ項目を並べる。同じ一覧の再通知も受理する。リストの終了時点に未完の項目が残っていてもよい |

未完の item がなく、`turn.completed` とプロセスの正常終了が一致すれば、既存の判定関数で試験証拠を照合する。`turn.failed` と非ゼロ終了の一致は `blocked`。item の成否、メッセージ本文、コマンドや変更パスを試験証拠に算入しない。それらを再生結果に転記したり、ファイルやコマンドとして開いたりしない。試験証拠と独立レビューがない同梱例は `verify` で止まる。

独立の `error` イベント、`error` item、MCP、collab、web 検索、コマンドの `declined`、表にないイベント順序、複数ターンは未対応として拒否する。余分なフィールド、未知の版、終端後の行、検証上限を超えたログも拒否する。

ログは UTF-8 として検証し、JSON のエスケープを復元した後も Rust の文字列で表せることを求める。正しいサロゲートペアは受理し、孤立したサロゲートは行番号を添えて拒否する。

確認したのはタグの型定義とコメント、および監督者が再現した報告形式。送出実装の全分岐と実バイナリの動作は未検証。fixture はこの資料に沿って作った合成データで、再生器が扱うのは監督者が指定したローカル入力まで。[合成例の実行方法](../../README.md)
