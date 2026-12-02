# 実験票レビュー CLI v0

Node.js 22 以降で、固定計画と提出証拠をローカルで照合する。

## Moon Sky の保存票を照合する

リポジトリのルートで、同梱のスナップショットが指す候補 SHA を表示する。

```text
node -p "require('./docs/pilots/moon-sky-pr-1/snapshot.json').candidate_sha"
```

Moon Sky の Draft PR #1 で記録した `ec4f2162a74aefa601500d2511c7fa316e979053` と一致した場合だけ、次のコマンドで固定済みの証拠票を1回照合する。末尾の `-` は独立レビュー未受領を表す。この手順で製品や実機の再測定は行わない。[候補と測定時の記録](docs/pilots/moon-sky-pr-1/README.md)

```text
node loop-cli.mjs --diagnostics docs/pilots/moon-sky-pr-1/snapshot.json docs/pilots/moon-sky-pr-1/plan.json docs/pilots/moon-sky-pr-1/evidence.json -
```

期待する終了値は 1。JSON の `status` は `verify`、`reason` は `incomplete_evidence`。監督者は診断を凍結計画の `success_rule` と照らして、次の作業を割り当てる。[plan.json の合格条件](docs/pilots/moon-sky-pr-1/plan.json)

| JSON の診断 | 次の人間の操作 |
| --- | --- |
| `signed-antipode` が `fail` | 製品担当が符号の違った2件を確認する。修正候補の SHA を固定し、11件すべてで期待符号が一致し、真反対では −180° を返すか再測定する。 |
| `manual-chart-ui` が `missing` | 画面は未測。担当者が対象候補の画面を操作し、権限要求なしに方位と高度の両方を変更できるか記録する。 |
| `review` が `not_received` | 独立レビューは未着。対象候補の必須証拠が揃ったら、実装者とは別の担当者に渡す。 |

新しい票を初めて受領するときは、証拠と独立レビューのピンがともに `null` の雛形を使う。[初回の証拠を受け取る](#初回の証拠を受け取る)

## 一連のレビューを試す

リポジトリのルートで次の1行を実行する。同梱の架空のカウンターを使い、保存ログの再生、レビュー判定、再凍結の順に既存の判定器を呼ぶ。各段階の結果と候補を日本語で表示する。

```text
node demo.mjs
```

1. 正常終了の記録だけでは証拠待ち。数値試験の証拠が届くと独立レビュー待ちになり、指定担当者のレビューが揃うと人の判断に進める。
2. Enter 後に入力欄からフォーカスが外れる反例を受理すると、対象は保留に戻る。独立項目だけが次の候補となり、依存項目しかない場合は候補が空になる。
3. 反例を必須試験にした修正版でも、新証拠と独立レビューを順に待つ。別の候補 SHA、旧証拠の流用、全体停止はそれぞれ独立した条件で試す。全体停止では候補が空になり、正規の再検証が揃った場合だけ保留を解除して人の判断に戻る。

機械で読む場合は `node demo.mjs --json` を使う。`schema_version: 1` と実際の観測順の `steps` を返す。終了値 0 は拒否や保留を含むデモの期待結果がすべて揃ったことを示す。判定と期待の不一致は 1、引数不正・入力の欠落や破損は 2。実案件の採否は監督者が決める。

**現場で試す前に**　まず公開可能な合成例を選び、候補・証拠・期待する停止段階をローカルに固定する。実装者とは別のレビュアー1人が再現手順と合格条件を照合する。外側の監督者は対象 SHA、担当者、証拠の出所と最新版を確認し、採否を判断する。実 Codex CLI を起動せずに、期待と実判定の不一致件数、証拠不足で人の判断に進んだ件数、同じ入力の再生で結果が変わった件数を記録できる。実物の証跡認証と一連の状態の永続化は未実装。

## 個別の票を照合する

実候補での試行は [PR #7 のシャドー試験結果](docs/pilots/pr-7/README.md) に掲載した。固定した計画、新しく取得した集計、独立レビュー未着時の判定、別候補への流用を拒否した結果を再照合できる。

別製品での適用例は [月の方角合わせのシャドー評価](docs/pilots/moon-sky-pr-1/README.md) を参照。方向差の符号不一致と、必須の画面操作が未測であることを既存の判定器で照合した。

入力は引数で指定した UTF-8 JSON ファイル。票中の出典、手順、パス、URL は表示用の文字列として扱う。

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

`thermal` と `trial-order` の計画を更新した場合は、監督側がファイルの全バイトから SHA-256（小文字16進数）を再計算し、対応する `evidence.json` の `plan_sha256` に設定する。`node --test tests/cli.test.mjs` で受入試験を実行できる。テストは OS の一時ディレクトリに票を複製し、終了時に削除する。

`thermal` の期待値は `REVIEWING`、提案は継続。合成計算の確認までで、理解度は未測定。`trial-order` の期待値は `HOLD`。`matched-workflow` には実操作（`observed`）が必要で、提出行は合成試験（`synthetic`）かつ未確認（`unverified`）。既存の CSV 出力に対する作業上の優位は未判定。

両票の時刻と保存・公開状態は合成 fixture の値。数字だけの入力・成果物ハッシュは添付ファイルのない参照例で、CLI が確認するのは形式まで。計画ファイルのみバイト列から SHA-256 を照合する。

## ローカルレビューの外側ループ

Codex の終了通知を受けても完了にはしない。監督者が固定した対象・試行と独立レビューを照合し、現在の項目の判定と次の操作の提案までを JSON で返す。実運用のイベント受信や dispatch は未接続。

`node loop-cli.mjs SNAPSHOT PLAN EVIDENCE|- REVIEW|-` は4引数を取る。証拠またはレビューをまだ受け取っていない場合は、対応する引数に `-` を指定する。スナップショットの未受領欄は `null` にする。

| 判定 | 意味 | 終了値 |
| --- | --- | --- |
| `verify` | 証拠や独立レビューの収集・照合が必要 | 1 |
| `request_changes` | 対象の試験 ID、再現手順、観測結果、合格条件を添えて差し戻せる | 1 |
| `review_ready` | 全必須試験と担当の独立レビューが一致し、監督者が判断できる | 0 |
| `blocked` | 環境・ポリシー・依存・手動判断・再試行停止など。理由と、提案可能なら独立項目を返す | 1 |

外側の CLI は引数、読取り、入力契約のエラーも標準出力に JSON で返す。この場合は `blocked`、提案なし、終了値 2 となる。

試験ごとの保留理由を知るには、先頭に `--diagnostics` を付ける。[Moon Sky の保存票を照合する](#moon-sky-の保存票を照合する)

`diagnostics.review` は独立レビューの受領状況を表す。PR #7 の保存票では `issues: []`、`review: "not_received"` となり、次の提案は独立レビューの取得になる。診断表示ではスナップショットの全体停止を確認した時点で、残りのファイルを開かず終了する。全体停止・権限拒否・入力拒否では `diagnostics: null` を返す。読み取り順と終了値は [ADR 0006](docs/adr/0006-actionable-diagnostics.md) に記載する。

同梱の [スナップショット](fixtures/review-loop/snapshot.json)、[計画](fixtures/review-loop/plan.json)、[証拠](fixtures/review-loop/evidence.json)、[独立レビュー](fixtures/review-loop/review.json) は、架空のカウンターの同じ試行を指す。この4ファイルの組で `review_ready` を再現できる。

```text
node loop-cli.mjs fixtures/review-loop/snapshot.json fixtures/review-loop/plan.json fixtures/review-loop/evidence.json fixtures/review-loop/review.json
node --test tests/review-loop.test.mjs tests/queue.test.mjs
```

試行とレビューの固定、再試行の停止、独立項目の選び方は [ローカルレビュー判定の ADR](docs/adr/0001-local-review-loop.md) に記載する。

### 初回の証拠を受け取る

CI から票を作る担当者は、各試験の結果行を書く前に、計画の候補とテスト開始時の checkout を照合する。既存の受領処理は票に書かれた SHA 同士を比較するため、PR の head を `tested_sha` に転記しただけでも、その取り違えを検出できない。[CI の結果を候補に結び付ける手順と合成例](docs/ci-trial.md)

監督者が指定したスナップショット雛形、凍結計画、証拠票をこの順で渡す。同梱の架空のカウンターでは次の1行で、証拠の SHA-256 を設定した次のスナップショット候補が標準出力に出る。

```text
node receipt-cli.mjs fixtures/codex-exit/snapshot.json fixtures/review-loop/plan.json fixtures/review-loop/evidence.json
```

終了値0は候補を組み立てられたことを示す。監督者が出所と内容を確認して採用する場合だけ、標準出力の JSON を未使用の名前（例 `received-snapshot.json`）に保存する。ピンの手編集は不要。次のコマンドで、この例は `verify / independent_review_required`、終了値1になる。

```text
node loop-cli.mjs --diagnostics received-snapshot.json fixtures/review-loop/plan.json fixtures/review-loop/evidence.json -
```

保存前に診断だけを確認する場合は、次の1行を使う。標準出力は上の二段手順と同じ診断 JSON で、この例の終了値は1（独立レビュー待ち）。候補の一時ファイルは不要。

```text
node receipt-cli.mjs --check fixtures/codex-exit/snapshot.json fixtures/review-loop/plan.json fixtures/review-loop/evidence.json
```

両モードとも、受領自体が保留なら終了値1、票の欠落やピンの不一致などの入力エラーなら終了値2となる。この場合は標準出力が空になり、標準エラーに理由が出る。受領できる条件と証拠の扱いは [ADR 0007](docs/adr/0007-evidence-receipt.md) に記載する。

## 保存した終了イベントを再生する

`node replay-cli.mjs ENVELOPE EVENTS SNAPSHOT PLAN EVIDENCE|- REVIEW|-` は、監督者の実行記録と保存済みの `codex exec --json` 形式の JSONL を照合する。スナップショットと計画は必須。試験証拠と独立レビューの未受領欄には `-` を渡す。

```text
node replay-cli.mjs fixtures/codex-exit/envelope.json fixtures/codex-exit/events.jsonl fixtures/codex-exit/snapshot.json fixtures/review-loop/plan.json - -
```

同梱例では架空の試行が `turn.completed` で終わり、監督者の観測した終了コードは 0。出力には終了証跡 `exit_evidence` が入り、試験証拠は未受領なので外側ループの `decision.status` は `verify`、再生 CLI の終了値は 1 となる。終了値 0 は `review_ready`、2 は入力拒否。拒否時は終了証跡も提案も返さない。

全体の回帰は `node --test tests/*.test.mjs` と `node tests/independent.mjs .` で実行できる。対応するログ形式と信頼の前提は [終了再生の ADR](docs/adr/0002-codex-exit-replay.md) に記載する。

### タグを指定して再生する

監督者が `rust-v0.173.0` のイベント契約を選ぶときは、実行記録に `"schema_version": 2` と `"profile": "rust-v0.173.0"` を指定する。版1は従来の合成仕様専用。ログの内容による版の自動選択は行わない。

```text
node replay-cli.mjs fixtures/codex-release/envelope.json fixtures/codex-release/events.jsonl fixtures/codex-exit/snapshot.json fixtures/review-loop/plan.json - -
```

この合成例は開始イベントを伴わない `file_change` と5項目の `usage` を含む。期待値は終了証跡あり、`verify / incomplete_evidence`、CLI 終了値1。実バイナリとの照合は未実施。受理する型と順序は [タグ別プロファイルの ADR](docs/adr/0003-codex-release-schema.md) に記載する。

### 0.172.0 のターン開始前エラーを診断する

監督者が `rust-v0.172.0` を指定した実行記録と、対応する合成 JSONL を渡す。

```text
node pre-turn-cli.mjs fixtures/pre-turn-0172/run.json fixtures/pre-turn-0172/events.jsonl
```

この例はプロセス終了値0、ターン開始前のエラー5件、マーカー応答1件、ターン終了の組み合わせを再現する。診断結果は `{"classification":"zero_exit_with_pre_turn_errors","evidence_eligible":false}`、診断 CLI の終了値は1。終了証跡の発行やレビュー判定には接続しない。識別する範囲と残りの区分は [ADR 0008](docs/adr/0008-pre-turn-diagnostic.md) に記載する。

## 計画外の独立反例を保留する

監督者が未解決の反例を認めた項目には、版2のスナップショットと、そこで SHA-256 を固定した反例票を使う。次の合成例は、計画済みの数値試験と通常のレビューが通っていても、キーボード操作でフォーカスが失われるという別の観測が残る場合を示す。

```text
node loop-cli.mjs fixtures/independent-counterexample/snapshot.json fixtures/review-loop/plan.json fixtures/review-loop/evidence.json fixtures/review-loop/review.json fixtures/independent-counterexample/counterexamples.json
```

期待値は終了値1、`blocked / open_counterexample`。対象の `counter` は確認と再凍結を待ち、`proposal.item` は依存条件を満たした `independent` になる。反例を受理した項目では反例票を最後の引数に固定する。この呼び出しに旧スナップショットを渡すと終了値2で拒否する。保存ログを使う `replay-cli.mjs` でも同じ票を最後の引数に加え、実行記録には版2スナップショットの全バイトを固定する。

版2には解除操作がない。次版の計画・証拠・独立レビューへの引き継ぎと、監督者が保管する入力の境界は [ADR 0004](docs/adr/0004-independent-counterexample.md) に記載する。

## 再凍結した項目を独立再検証する

監督者は旧反例票の全件を確認し、それぞれの再現手順と合格条件を次の凍結計画の必須試験に加える。版3の遷移票で旧スナップショットと後継計画を指定する。後継の全必須試験の新しい合格証拠と、その証拠を確認した指定レビュアーの `accept` が揃うと、対象項目について人が判断できる。

```text
node refreeze-cli.mjs TRANSITION OLD_SNAPSHOT OLD_PLAN OLD_EVIDENCE OLD_REVIEW|- OLD_COUNTEREXAMPLES NEW_PLAN NEW_EVIDENCE|- NEW_REVIEW|-
```

9引数はすべて明示する。未受領の証拠・通常レビューには、対応する遷移票または旧スナップショットのピンを `null` とし、引数に `-` を渡す。旧試験証拠と旧反例票は必須。次の合成例は、数値の試験に加え、Enter 後も入力欄にフォーカスが残る条件まで再検証した記録を読む。

```text
node refreeze-cli.mjs fixtures/refreeze/transition.json fixtures/independent-counterexample/snapshot.json fixtures/review-loop/plan.json fixtures/review-loop/evidence.json fixtures/review-loop/review.json fixtures/independent-counterexample/counterexamples.json fixtures/refreeze/plan.json fixtures/refreeze/evidence.json fixtures/refreeze/review.json
```

| 終了値 | 判定と対象項目 |
| --- | --- |
| 0 | `review_ready / independently_reverified`、`hold_released: true`。上の合成例の期待値。`verified_transition_sha256` が監督者の現在の遷移票と一致することを確認して採否判断に進む |
| 1 | `blocked`、`hold_released: false`。未受領・失敗・スキップ・確認待ち・権限停止などで保留継続。全体停止では候補も返さない |
| 2 | `blocked`、`hold_released: false`、`proposal: null`。入力拒否。固定済みの添付票の欠落や差し替えもここに含む |

同じ旧入力を版2の CLI に渡すと引き続き `open_counterexample` になる。どちらの呼び出しも入力を更新しない。監督者が保管する最新版、解除判定の適用範囲、試験証拠の出所については [ADR 0005](docs/adr/0005-counterexample-refreeze.md) を参照。
