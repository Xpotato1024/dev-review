# 実験票レビュー CLI v0

Node.js 22 以降で、固定計画と提出証拠をローカルで照合する。入力は引数で指定した UTF-8 JSON ファイル。票中の出典、手順、パス、URL は表示用の文字列として扱う。

```text
node cli.mjs validate-plan PLAN
node cli.mjs validate-evidence PLAN EVIDENCE
node cli.mjs render-review PLAN EVIDENCE
```

| 操作 | 標準出力と終了値 |
| --- | --- |
| `validate-plan` | 固定計画が有効なら `FROZEN` と計画の SHA-256 を含む JSON、終了値 0 |
| `validate-evidence` | 全必須試験を算入できれば `REVIEWING` と計画上の提案を含む JSON、終了値 0。保留は終了値 1 |
| `render-review` | 構造と SHA の照合に成功した票を日本語 Markdown に変換。`REVIEWING` と `HOLD` はともに終了値 0 |

エラー時は標準出力を空にし、標準エラーに `code` と `path` を含む JSON を1件出す。`HOLD` の `issues` には必須試験 ID と全保留理由が入る。引数、読取り、構造、識別子、SHA のエラーは終了値 2。レビュー生成もそこで止まる。

## 照合規則

- フィールドは fixture に示したものが各階層で必須。未知のキーを拒否する。同じオブジェクト内に同名のキーが複数あれば、入れ子でも `DUPLICATE_JSON_KEY` とする。キー名は JSON エスケープを復元して照合する。文字列は空白だけの値、改行、制御文字を許さない。ID は Unicode の文字・数字または `_` で始まり、後続には結合文字と `.` `-` も使える。版と試行回数は正の安全な整数。時刻は実在する UTC の秒単位 `YYYY-MM-DDTHH:mm:ssZ`。
- 証拠の `id` と `revision` は計画と一致させる。`plan_sha256` は改行、BOM を含む計画ファイルの全バイトから計算する。全行で `tested_sha`、`submitted_sha`、`candidate.sha` が一致することを求める。
- `required_test_ids` が v0 の試験一覧。`required_test_kinds` は、この一覧の全 ID を過不足なくキーに持つオブジェクト。各 ID に必要な証拠の種類を `synthetic`、`observed`、`official`、`post` のいずれかで指定する。
- 各 ID の結果は最大1行で、`(trial_id, attempt)` も一意。凍結時刻以降の `pass` で、証拠の種類が計画と一致する行を算入する。許容された種類でも計画と異なれば `kind_mismatch` で保留する。他の保留理由は `missing`、`fail`、`skipped`、`unverified`、`pre_freeze`。固定前の記録は探索資料としてカードに残る。
- `REVIEWING` は担当者が必須試験の記録をレビューできる状態。`proposed_decision` は計画に固定した提案であり、採否、利用者への効果、需要、公開品質は別に判断する。保存・プレビュー・本番はそれぞれ提出値を表示する。`remote_verified` の場合だけ提出 SHA と同じ `remote_sha` が必要で、他は明示的に `null` とする。

## 同梱票とテスト

各 `plan.json` の配置・更新後に、監督側がそのファイルの全バイトから SHA-256（小文字16進数）を再計算し、対応する `evidence.json` の `plan_sha256` に設定する。初期値は `PLACEHOLDER_PLAN_SHA256`。この準備後に `node --test tests/cli.test.mjs` で受入試験を実行できる。テストは OS の一時ディレクトリに票を複製し、終了時に削除する。

`thermal` の期待値は `REVIEWING`、提案は継続。合成計算の確認までで、理解度は未測定。`trial-order` の期待値は `HOLD`。`matched-workflow` には実操作（`observed`）が必要で、提出行は合成試験（`synthetic`）かつ未確認（`unverified`）。既存の CSV 出力に対する作業上の優位は未判定。

両票の時刻と保存・公開状態は合成 fixture の値。数字だけの入力・成果物ハッシュは添付ファイルのない参照例で、CLI が確認するのは形式まで。計画ファイルのみバイト列から SHA-256 を照合する。
